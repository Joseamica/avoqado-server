/**
 * Mobile Cash Drawer Service
 *
 * Cash drawer session management for iOS/Android POS apps.
 * Tracks open/close, pay-in, pay-out, and cash sales.
 */

import { horaDelMovimientoDeLaCola } from '@/services/shared/horaRealSinRed'
import { dondeHoraRealEntre } from '@/services/shared/horaRealDelAparato'
import prisma from '../../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../../utils/retry'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, InternalServerError, NotFoundError } from '../../errors/AppError'
import { logAction } from '../dashboard/activity-log.service'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { lockShiftLifecycleForVenue } from '../shared/shiftLifecycleLock'
import { DEL_CORTE, eventosDelCorte, llegoDespuesDe, NADA_LLEGO_DESPUES, type LoQueLlegoDespues } from '../shared/eventosDelCorte'
import {
  UNICO_LLAVE_DEL_EVENTO,
  abrirTurnoDeCaja,
  acotarOpenedAt,
  cajaDeLaFila,
  cerrarTurnoDeCaja,
  esChoqueDelUnico,
  turnoAbiertoDeLaCaja,
} from '../shared/turnoDeCaja'
import { type Caja, cajaDeLaPeticion, cajaKey, sesionAbiertaWhere } from '../shared/cajaDelAparato'
import { isAutoClosedSession } from '../shared/cashDrawerAutoClose'
import { asegurarLaLiga } from '../shared/parejaDeCierre'
import {
  fotoDeLaCaja,
  leerFotoEn,
  leerFotoSinTransaccion,
  olvidarCajasAbiertas,
  type CajaDelSondeo,
} from '../shared/cajasAbiertasEnMemoria'
import { subirVersionDeCajas } from '../shared/versionDeCajas'
import {
  adoptarAntesDeFirmar,
  cashRefundDrawerLocalId,
  efectivoAntesDeAbrir,
  NOTA_ANTES_DE_ABRIR,
  paymentIdDeLaVentaDelServidor,
} from '../shared/cashDrawerPosting'
import { getContext } from '@/observability/executionContext'
import { autorDeLaCredencialDeRelevo } from '../../security'
import { Decimal } from '@prisma/client/runtime/library'
import { CashDrawerEventType, PaymentMethod, Prisma } from '@prisma/client'
import {
  MAX_GRUPOS_DEL_CORTE,
  desgloseDeLaFoto,
  guardarFotoDelDesglose,
  leerFotoConPorOrigen,
  type FotoDelDesglose,
} from '../shared/desgloseAlFirmar'
import { enUnaFoto } from '../dashboard/staffPay/foto'
import { sinEfectivoDeOtroCorte } from '../shared/paymentShiftClaim'
import { porOrigenDe, type FilaConDinero, type RenglonPorOrigen } from '../shared/seccionDelCobro'

/**
 * Largo máximo de la llave de idempotencia que un cliente puede mandar.
 *
 * 🔴 NO es un número al azar: es el techo de lo que la propia plataforma genera, con holgura.
 * Las llaves reales de hoy son un UUID del POS (36) o una derivada del `paymentId`
 * (`srv-cash-sale:` + cuid = 39, el más largo del repo — ver `shared/cashDrawerPosting.ts`).
 * 64 deja sitio para un prefijo nuevo o un id más largo sin que ninguna llave legítima quepa
 * justa, y a la vez impide que un cliente meta kilobytes en una columna INDEXADA: sin tope,
 * una llave gigante o revienta el índice btree de Postgres con un error críptico (500 por lo
 * que debería ser un 400) o infla el índice del que depende la protección contra el doble
 * cobro. El límite se aplica en TODAS las puertas que aceptan la llave del cliente
 * (`pay-in`, `pay-out`, `sync`), no sólo en las nuevas.
 */
const LOCAL_ID_MAX_LENGTH = 64

/**
 * Normaliza la llave que manda el cliente: ausente → `null` (app vieja, sigue igual);
 * presente pero inservible → 400 explícito, nunca un 500 desde el índice.
 *
 * NO se recorta el valor: la llave la elige el cliente y tiene que poder reenviar EXACTAMENTE
 * la misma cadena para que el dedupe empareje. Sólo se rechaza la que no sirve como llave.
 */
export function normalizeLocalId(raw: unknown, campo = 'localId'): string | null {
  if (raw === undefined || raw === null) return null

  if (typeof raw !== 'string') {
    throw new BadRequestError(`${campo} debe ser texto`)
  }
  if (raw.trim().length === 0) {
    throw new BadRequestError(`${campo} no puede venir vacío`)
  }
  if (raw.length > LOCAL_ID_MAX_LENGTH) {
    throw new BadRequestError(`${campo} no puede exceder ${LOCAL_ID_MAX_LENGTH} caracteres`)
  }

  return raw
}

// ============================================================================
// GET CURRENT SESSION
// ============================================================================

/**
 * Get the current open cash drawer session for a venue, including all events.
 * Varias cajas (Task 5): la gaveta de la caja del aparato que pregunta («Ninguna» no tiene), o la de `caja` si se pide una.
 */
type LectorDeLaCaja = Pick<Prisma.TransactionClient, 'cashDrawerSession' | 'cashRegister' | 'terminal' | 'payment' | 'venue' | '$queryRaw'>

export async function getCurrentSession(venueId: string, incluirEsperado = false, caja?: Caja, db: LectorDeLaCaja = prisma) {
  const deQuien = caja ?? (await cajaDeLaPeticion(db, venueId))
  if (deQuien.tipo === 'NINGUNA') return null
  const session = await db.cashDrawerSession.findFirst({
    where: sesionAbiertaWhere(venueId, deQuien),
    include: { events: eventosDelCorte({ orderBy: { createdAt: 'desc' } }) },
  })
  if (!session) return null
  return formatSession(session, incluirEsperado, await llavesDeLosCobros(venueId, session.events, db))
}

/** La caja de `?caja=`: `PRINCIPAL` o el id de una caja de ESTE negocio (archivada incluida: es una lectura). Otra cosa → 404. */
async function cajaPedida(venueId: string, pedida: string, db: LectorDeLaCaja = prisma): Promise<Caja> {
  if (pedida === 'PRINCIPAL') return { tipo: 'PRINCIPAL' }
  const caja = /^c[a-z0-9]{24}$/.test(pedida)
    ? await db.cashRegister.findFirst({ where: { id: pedida, venueId }, select: { id: true } })
    : null
  if (!caja) throw new NotFoundError('Esa caja no existe en este negocio', 'CAJA_NO_EXISTE')
  return { tipo: 'EXTRA', id: caja.id }
}

/**
 * `GET …/cash-drawer/current` (varias cajas, Task 8). `sesion` es lo de siempre (la gaveta abierta de la caja, o null), y al lado viaja
 * la caja que se contestó, lo cobrado antes de abrir hoy en ella (lo que la apertura va a sumar sola) y su último cierre (el prellenado
 * del fondo). `cajaPedida` (`?caja=PRINCIPAL|<id>`) elige la caja; sin él, la del aparato que pregunta (app vieja o sin aparato: la
 * principal), como hoy.
 */
export async function getCajaActual(venueId: string, incluirEsperado = false, pedida?: string) {
  // hz:de3ca3e4:D1 (salida A, S3; Codex plan r2 #3): `sesion` y `fotoDeLaCaja` salen de la MISMA transacción `REPEATABLE READ`, así
  // que nunca dicen cosas distintas (una foto «de después» con una sesión «de antes» dejaba «Abrir caja» con la caja ya abierta).
  try {
    return await prisma.$transaction(tx => armarCajaActual(tx, venueId, incluirEsperado, pedida, () => leerFotoEn(tx, venueId)), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      // Codex a-codigo r2 #1: la hoja de ANDROID espera 4 s; una transacción más larga ya no le sirve, mejor la lectura suelta.
      timeout: 3_000,
    })
  } catch (error) {
    if (error instanceof NotFoundError) throw error
    // Codex a-codigo-r1 #5 y r2 #1: si la transacción falla, la caja sale como antes y la foto se lee aparte, entre dos lecturas del
    // número (sin foto si cambió en medio, o si su lectura también falla).
    logger.warn('[caja] /current: falló la lectura en una sola transacción; la foto va aparte', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return armarCajaActual(prisma, venueId, incluirEsperado, pedida, () => leerFotoSinTransaccion(prisma, venueId).catch(() => null))
  }
}

async function armarCajaActual(
  db: LectorDeLaCaja,
  venueId: string,
  incluirEsperado: boolean,
  pedida: string | undefined,
  leerFoto: () => Promise<Awaited<ReturnType<typeof leerFotoEn>> | null>,
) {
  const caja = pedida ? await cajaPedida(venueId, pedida, db) : await cajaDeLaPeticion(db, venueId)
  const foto = await leerFoto()
  let fotoDeLaCajaPedida: CajaDelSondeo | null = null
  try {
    fotoDeLaCajaPedida = foto ? fotoDeLaCaja(caja, foto) : null
  } catch {
    fotoDeLaCajaPedida = null // la caja no viene en la foto (archivada fuera del tope): sin foto, el POS espera la siguiente
  }
  if (caja.tipo === 'NINGUNA') {
    return {
      sesion: null,
      caja: { id: null, nombre: 'Ninguna', ninguna: true },
      efectivoAntesDeAbrir: null,
      ultimaCerradaId: null,
      fotoDeLaCaja: fotoDeLaCajaPedida,
    }
  }
  const cashRegisterId = cajaKey(caja)
  const [sesion, registro, ultimaCerrada, antes] = await Promise.all([
    getCurrentSession(venueId, incluirEsperado, caja, db),
    cashRegisterId ? db.cashRegister.findFirst({ where: { id: cashRegisterId, venueId }, select: { name: true } }) : null,
    db.cashDrawerSession.findFirst({
      where: { venueId, cashRegisterId, status: 'CLOSED' },
      orderBy: [{ closedAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    }),
    efectivoAntesDeAbrir(db, { venueId, caja }),
  ])
  return {
    sesion,
    caja: { id: cashRegisterId, nombre: registro?.name ?? 'Caja principal', ninguna: false },
    efectivoAntesDeAbrir: antes ? { cents: antes.cents, desde: antes.desde.toISOString() } : null,
    ultimaCerradaId: ultimaCerrada?.id ?? null,
    fotoDeLaCaja: fotoDeLaCajaPedida,
  }
}

/** Ventana de «se calló»: más de 60 s sin latido (ya no está viva) y menos de 12 h (si no, está apagada o abandonada). */
const CALLADA_DESDE_MS = 60_000
const CALLADA_HASTA_MS = 12 * 60 * 60_000
const TOPE_SIN_CONECTAR = 50

/**
 * hz:de3ca3e4:D1 (plan v12 §9): las OTRAS cajas POS de la sucursal (ANDROID, iOS, WINDOWS) que se callaron hace más de 60 s y menos de
 * 12 h, sin las retiradas ni el aparato que pide (por su serial o su `X-Device-ID`; sin aparato conocido, no se excluye ninguno). La hoja
 * de «Cerrar caja» las enseña como «Última actividad de Barra: 20:45»: lo que cobraron sin red puede llegar después del corte.
 * Informativo: si la lectura falla, `undefined` (la respuesta sale sin el campo) y nunca tumba `/current`.
 */
export async function aparatosSinConectar(
  venueId: string,
  ahora: Date = new Date(),
): Promise<Array<{ nombre: string; ultimaVez: string }> | undefined> {
  try {
    const ctx = getContext()
    const filas = await prisma.terminal.findMany({
      where: {
        venueId,
        type: { in: ['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'] },
        status: { not: 'RETIRED' },
        lastHeartbeat: { lt: new Date(ahora.getTime() - CALLADA_DESDE_MS), gt: new Date(ahora.getTime() - CALLADA_HASTA_MS) },
      },
      select: { name: true, lastHeartbeat: true, serialNumber: true, deviceUid: true },
      orderBy: [{ lastHeartbeat: 'desc' }, { id: 'asc' }],
      take: TOPE_SIN_CONECTAR + 1, // +1: el propio aparato puede venir en la lista
    })
    const esElQuePide = (t: { serialNumber: string | null; deviceUid: string | null }) =>
      (!!ctx?.terminalSerial && t.serialNumber === ctx.terminalSerial) || (!!ctx?.aparatoDelPos && t.deviceUid === ctx.aparatoDelPos)
    return filas
      .filter(t => !esElQuePide(t))
      .slice(0, TOPE_SIN_CONECTAR)
      .map(t => ({ nombre: t.name, ultimaVez: t.lastHeartbeat!.toISOString() }))
  } catch (error) {
    logger.error('[caja] /current: no se pudieron leer los aparatos sin conectar; la respuesta sale sin ellos', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

// ============================================================================
// OPEN SESSION
// ============================================================================

interface OpenSessionParams {
  venueId: string
  staffId: string
  staffName: string
  startingAmount: number // dollars (e.g. 10.50 = $10.50)
  deviceName?: string
  /**
   * 🔴 LLAVE IDEMPOTENTE de la apertura (Task 8b N1, 5-sep-2026). OPCIONAL y ADITIVA: una app ya
   * distribuida que no la mande se comporta EXACTAMENTE como hoy. Es el id con el que la app guardó
   * la apertura en su cola durable (Android: el id del evento OPEN local; iOS: el de su sesión). Con
   * ella, un reintento devuelve la MISMA caja (200) en vez de «ligar la caja de otro» sobre la propia.
   * Llega cruda del cuerpo y se normaliza aquí: 400 si es basura, nunca un 500 desde el índice.
   */
  localId?: string | null
  /** hz:45c542ef:D4: quién tocó «Abrir caja» en el aparato (`autorDelMovimiento`). Ausente = la sesión, como siempre. */
  autorDelAparato?: unknown
  firmaDelAutor?: unknown
  sid?: string
  /**
   * 🔴 La hora REAL a la que el aparato abrió la caja (ISO-8601 o epoch en ms), para una apertura
   * reproducida desde la cola. Sin ella el servidor estampaba la hora del REPLAY (medido: abierta
   * 10:22, registrada 10:31) y las ventas hechas sin red quedaban fuera de la ventana de la caja.
   * Ilegible ⇒ 400 aquí; la ACOTACIÓN (futuro, más de 24 h) es dinero y vive en `acotarOpenedAt`.
   */
  openedAt?: string | number | null
  /**
   * Varias cajas (hz:de3ca3e4:D1, Task 6), OPCIONAL y ADITIVO: la caja que se abre (`CashRegister.id`). Ausente o null = la
   * principal, aunque el aparato ya esté en otra caja: una app vieja encola su OPEN sin caja y ése siempre fue de la principal.
   * Llega crudo del cuerpo y se valida aquí: 400 si no es una caja vigente de este negocio.
   */
  cajaId?: string | null
}

/** La caja que pide un OPEN: ausente = la principal; si no, una caja vigente de ESTE negocio (400 si no). */
async function cajaDelOpen(venueId: string, cajaId: unknown): Promise<Caja> {
  if (cajaId === undefined || cajaId === null) return { tipo: 'PRINCIPAL' }
  if (typeof cajaId !== 'string' || !/^c[a-z0-9]{24}$/.test(cajaId)) {
    throw new BadRequestError('cajaId debe ser el id de una caja', 'CAJA_ID_INVALIDO')
  }
  const fila = await prisma.cashRegister.findFirst({ where: { id: cajaId, venueId, archivedAt: null }, select: { id: true } })
  if (!fila) throw new BadRequestError('Esa caja no existe en esta sucursal o ya se archivó', 'CAJA_NO_EXISTE')
  return { tipo: 'EXTRA', id: fila.id }
}

/**
 * La hora del aparato, o `null` si no viene. Una hora ILEGIBLE es 400 aquí —nunca un `Invalid Date`
 * camino a Postgres— y la ACOTACIÓN (futuro, más de 24 h) vive en `acotarOpenedAt`
 * (`shared/turnoDeCaja.ts`), que es quien decide dinero. Se acepta epoch en milisegundos además del
 * ISO porque es lo que un reloj de Android tiene a mano (`System.currentTimeMillis()`).
 */
function parseOpenedAt(raw: unknown): Date | null {
  const MENSAJE = 'openedAt debe ser una fecha ISO-8601 o un epoch en milisegundos'
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new BadRequestError(MENSAJE)
    return new Date(raw)
  }
  if (typeof raw !== 'string') throw new BadRequestError(MENSAJE)
  const parsed = new Date(raw)
  if (Number.isNaN(parsed.getTime())) throw new BadRequestError(MENSAJE)
  return parsed
}

/**
 * Open a new cash drawer session. Only one session can be open per venue at a time.
 */
/**
 * Las apps mandan `staffName` opcional y el controlador rellenaba 'Staff' cuando faltaba — así el
 * dashboard («Caja física») decía "Abierta por Staff" (visto en /full-testing 27-ago). Si viene un
 * nombre real se respeta; si no, se resuelve del `Staff` y sólo en último caso queda 'Staff'.
 */
export async function resolveMobileStaffName(staffId: string | null | undefined, provided?: string | null): Promise<string> {
  const given = (provided || '').trim()
  if (given && given !== 'Staff') return given
  if (!staffId) return given || 'Staff'
  try {
    const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true } })
    const name = [staff?.firstName, staff?.lastName].filter(Boolean).join(' ').trim()
    return name || given || 'Staff'
  } catch {
    return given || 'Staff'
  }
}

/**
 * Abre la caja desde la tablet — la puerta del POS móvil (`POST /mobile/venues/:id/cash-drawer/open`).
 *
 * 🔴 **Desde la Fase 2 (3-sep-2026) esta ruta NO abre sólo el cajón: abre EL TURNO DE CAJA DEL
 * NEGOCIO**, que es un solo gesto con dos registros ligados (`abrirTurnoDeCaja` en
 * `shared/turnoDeCaja.ts`). Antes el negocio abría dos cosas cada mañana —la Caja aquí con su fondo
 * y el Turno en la PAX con otro— para UNA sola gaveta física, y los cobros de quien no había
 * abierto turno caían FUERA de todo turno (Testarudo, 1-sep-2026: 78 de 92 cobros, $10,337).
 *
 * **Quien llama sigue siendo la ruta de SIEMPRE, y ése es el punto**: Android e iOS reciben el gesto
 * único sin actualizarse, y el servidor se puede desplegar solo.
 *
 * ── Qué cambia para el POS, y qué no ───────────────────────────────────────────────────────
 *
 * · La respuesta es la sesión de siempre (`formatSession`, campo por campo) MÁS `shiftId`, aditivo
 *   y opcional: los dos clientes parsean sólo las llaves que declaran.
 * · Con una caja ya abierta ya **no** contesta 409 «Ya existe una caja abierta»: LIGA y devuelve la
 *   que hay. Los dos clientes ya trataban ese 409 cayendo a `syncCurrentSession()` para adoptar la
 *   caja del servidor; ahora la adoptan directo, en la misma respuesta.
 * · Aparece un rechazo nuevo: con un cierre de TURNO en curso contesta 409 `SHIFT_CLOSE_IN_PROGRESS`
 *   y no abre nada. Es transitorio (milisegundos) y el POS ya abrió su caja en local; su siguiente
 *   `GET /current` la adopta. Ver el reporte de la Task 4 para el análisis del código de estado.
 *
 * @param incluirEsperado ¿el llamante tiene `cash-drawer:view-expected`? Al abrir, el esperado
 * ES el fondo que la persona acaba de teclear, así que ocultarlo no protege nada — pero sin el
 * flag el mismo usuario lo veía en `current` y no aquí, y un contrato que responde distinto
 * según el endpoint es el tipo de incoherencia que después nadie sabe explicar.
 */
export async function openSession(params: OpenSessionParams, incluirEsperado = false) {
  const { venueId, staffId, startingAmount, deviceName } = params

  // 🔴 La validación se queda AQUÍ, con su mensaje de siempre. `abrirTurnoDeCaja` también rechaza un
  // fondo negativo, pero con otro texto ("El fondo inicial…"), y ese texto es lo que el cajero ve.
  if (startingAmount < 0) {
    throw new BadRequestError('El monto inicial no puede ser negativo')
  }

  // Se validan ANTES de tocar la base, como en pay-in/pay-out: una llave basura no puede llegar al
  // índice único y una hora ilegible no puede llegar a Postgres. Las dos son 400 legibles.
  const localId = normalizeLocalId(params.localId)
  const openedAt = parseOpenedAt(params.openedAt)
  const caja = await cajaDelOpen(venueId, params.cajaId)
  // Todavía no hay caja: la frontera es la hora en que se abrió en el aparato, acotada como la guarda `abrirTurnoDeCaja`.
  const llegada = new Date()
  const autor = await autorDelMovimiento({
    venueId,
    sesion: staffId,
    declarado: params.autorDelAparato,
    firma: params.firmaDelAutor,
    localId,
    sid: params.sid,
    caja: { createdAt: acotarOpenedAt(openedAt, llegada).aplicado, closedAt: null },
    llegada,
  })
  const declarado = autor.staffId !== staffId ? autor.staffId : autor.visto

  const apertura = await abrirTurnoDeCaja({
    venueId,
    staffId,
    // El nombre lo resuelve el servicio con la MISMA regla que `resolveMobileStaffName` (si llega
    // el placeholder 'Staff' se saca del registro), sin repetir la consulta.
    staffName: params.staffName,
    startingCash: startingAmount,
    deviceName,
    source: 'CAJA_MOVIL',
    localId,
    openedAt,
    caja,
    ...(declarado ? { declarado: { staffId: declarado, comprobado: autor.staffId === declarado } } : {}),
  })

  // Se relee con los eventos porque el POS calcula su esperado EN EL APARATO a partir de ellos: sin
  // el evento OPEN, una caja recién abierta se leería con $0 de fondo. `formatSession` es la MISMA
  // función de `current` y de `close`, así que la forma no puede divergir entre endpoints.
  // hz:de3ca3e4:D1 (Codex a-plan r5 #2): la apertura ya se guardó; un corte de conexión al releer se reintenta (es una lectura) en vez de
  // un 500. Si aun así falla, el POS reintenta con la misma llave y recibe la misma caja: no se pierde nada, sólo tarda.
  const session = await retry(
    () =>
      prisma.cashDrawerSession.findUnique({
        where: { id: apertura.cashDrawerSessionId },
        include: { events: eventosDelCorte({ orderBy: { createdAt: 'desc' } }) },
      }),
    { retries: 2, initialDelay: 300, shouldRetry: shouldRetryDbConnectionError, context: 'cash-drawer.open.releer' },
  )
  if (!session) {
    // Imposible salvo que alguien borre la sesión entre la transacción y esta lectura.
    throw new InternalServerError('La caja se abrió pero no se pudo releer')
  }

  // `logAction(CASH_DRAWER_OPENED)` ya lo escribe `abrirTurnoDeCaja` — aquí duplicarlo pondría dos
  // renglones por apertura en la bitácora que el dueño audita.
  // `cajaCreada` / `shiftCreado` son ADITIVOS (los POS viejos los ignoran) y son lo único que le
  // permite al aparato distinguir «abrí una caja» de «me ligaron a la de otro»: con el turno del
  // negocio un 201 con la caja EXISTENTE es la respuesta normal a una segunda apertura, y sin
  // esta bandera el POS adoptaba la caja ajena como propia (revisión de 8b y auditoría de apps,
  // 2026-09-04): el fondo tecleado se perdía en silencio y los movimientos iban al arqueo ajeno.
  // 🔴 El ECHO de la llave sale de lo GUARDADO —el evento OPEN de la caja que se devuelve—, no de lo que
  // llegó en el request. Así, cuando el servidor LIGÓ a la caja de OTRO aparato, la app recibe la
  // llave de ESA apertura y sabe que no es la suya aunque coincidan modelo, cuenta y fondo (era el
  // residuo declarado en `esMiPropiaCaja` de las dos apps). `null` = caja sin llave (app o server viejos).
  const aperturaGuardada = session.events.find((e: { type: string }) => e.type === 'OPEN')
  // hz:de3ca3e4:D1 (Codex a-plan r4 #2): la apertura YA se guardó, como en el cierre: si falla leer las llaves de los cobros, la caja
  // sale sin ellas en vez de un 500 que dejaría al POS creyendo que no abrió (y a sus cobros esperando en la cola).
  const llaves = await llavesDeLosCobros(venueId, session.events).catch(error => {
    logger.warn('💵 [CASH-DRAWER] La caja se abrió pero no se pudieron leer las llaves de los cobros; sale sin ellas', {
      venueId,
      sessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return new Map<string, DatosDelCobro>()
  })
  return {
    ...formatSession(session, incluirEsperado, llaves),
    shiftId: apertura.shiftId,
    cajaCreada: apertura.cajaCreada,
    shiftCreado: apertura.shiftCreado,
    localId: aperturaGuardada?.localId ?? null,
    reintento: apertura.reintento === true,
    // Aditivo (varias cajas): `true` = esta apertura se ligó a la que ya estaba abierta en su caja (o es su reintento).
    ligada: apertura.ligada === true,
    versionDeLaOperacion: apertura.versionDeLaOperacion ?? null,
  }
}

// ============================================================================
// PAY IN
// ============================================================================

interface PayInOutParams {
  venueId: string
  staffId: string
  staffName: string
  amount: number // dollars (e.g. 20.00 = $20.00)
  note?: string
  /**
   * Caja a la que pertenece el movimiento (cola offline, Codex 3ª auditoría). Sin él se usa la abierta.
   * Si ESA caja ya cerró, el movimiento se acepta igual sobre ella —el dinero sí salió del cajón—, marcado `posteriorAlCierre`
   * y sin mover su corte firmado (D1, C1); nunca se carga a otra caja.
   */
  sessionId?: string | null
  /**
   * 🔴 LLAVE DE IDEMPOTENCIA DEL POS. OPCIONAL y ADITIVA (contrato /mobile: una app ya
   * distribuida que no la mande se comporta EXACTAMENTE como hoy).
   *
   * Es el id con el que la app guarda el movimiento en su base local — Android
   * `CashDrawerEventEntity.id`, un UUID estable; iOS el suyo — la MISMA llave que ya viaja
   * por `/cash-drawer/sync`. El push de un ingreso/retiro es fire-and-forget: si la respuesta
   * se pierde, el POS reintenta el MISMO movimiento y sin llave el servidor crea una SEGUNDA
   * fila que el arqueo da por buena (efectivo inventado, +$100 medido en Android).
   */
  localId?: string | null
  /**
   * StaffVenue del gerente cuyo PIN autorizó ESTE retiro (sólo `payOut`; lo pone el controlador desde
   * `authContext.overrideAuthorizedBy`). Aditivo: sin él todo queda como siempre.
   */
  authorizedByStaffVenueId?: string | null
  /**
   * Encargo 921513: cuándo se hizo el movimiento EN EL APARATO (ISO o epoch ms; el POS lo manda desde su cola). Se guarda acotado a la
   * vida de su caja (`horaDentroDeLaCaja`, la misma regla que `/cash-drawer/sync`). Ausente o ilegible: la de hoy, como siempre.
   */
  createdAt?: string | number | null
  /**
   * Encargo 921513 (Codex r2 y r3): cuánto esperó el movimiento en la cola, en ms, medido con el reloj MONOTÓNICO del aparato. Con
   * una edad creíble la hora es `llegada − edadMs` (`horaDelMovimientoDeLaCola`): el reloj de pared del aparato no participa.
   */
  edadMs?: unknown
  /** Cuándo ENTRÓ la petición (el controlador la toma antes de cualquier consulta). Sin ella, ahora. */
  llegada?: Date
  /**
   * hz:nube0000:na7ab987: el `staffId` del CUERPO = quien hizo el movimiento EN EL APARATO (la cola sin red lo sube con la sesión de
   * otra persona). Crudo del cuerpo: lo valida y lo acepta o no `autorDelMovimiento`. Ausente = la sesión, como siempre.
   */
  autorDelAparato?: unknown
  /** hz:45c542ef:D4: la credencial con que esa persona entró sin internet en este aparato. Prueba que fue ella; crudo del cuerpo. */
  firmaDelAutor?: unknown
  /** `Session.id` de quien sube (`authContext.sid`): de ahí sale el aparato contra el que se coteja al autor declarado. */
  sid?: string
  /** hz:de3ca3e4:D1 (P2): el `X-Device-ID` del POS autenticado que sube el movimiento (`aparatoDelPosDe`). Ausente = no se conoce. */
  aparato?: string
}

/**
 * Lo que devuelven `payIn` / `payOut`.
 *
 * `created` es la señal con la que el controlador elige el código HTTP: **201 cuando la fila
 * se creó, 200 cuando la llave ya existía** y se devuelve la que ya estaba. El CUERPO es
 * idéntico en los dos casos, así que un cliente que ignore el código sigue funcionando.
 */
export interface DrawerEventResult {
  event: ReturnType<typeof formatEvent>
  /** `false` = reintento: no se creó nada, se devolvió el movimiento que ya existía. */
  created: boolean
  /** Quién autorizó el retiro (gerente), o `null` si nadie lo autorizó. Igual en creado y en reintento. */
  authorizedBy: { id: string; name: string } | null
}

/**
 * 🔴 hz:nube0000:na7ab987 — QUIÉN firma un ingreso o retiro. La cajera A lo hace sin red, su sesión se cierra sola y entra B en el
 * mismo aparato: la cola lo sube con la sesión de B y antes quedaba A NOMBRE DE B. Ahora el aparato declara a A (`staffId` del cuerpo)
 * y se acepta si cuadra con lo que el SERVIDOR registró, sólo con relojes suyos (Codex r3 H1): viene de la cola (con `localId`), A
 * está ACTIVA en el negocio (sucursal y cuenta) y tuvo una sesión en ESE MISMO aparato que estuvo viva durante esa caja y nació ANTES
 * que la de B. La hora que manda el aparato no entra: con ella, la demora de la petición movía la frontera (Codex r2 #3, r3 H1).
 *
 * Es evidencia DECLARADA, no prueba (Codex r1 #1): el identificador del aparato (`X-Device-Id` → `Session.deviceId`) lo pone el
 * cliente. Acota el abuso a quien sí operó ese aparato en esa caja antes que B, y la bitácora siempre dice quién lo subió. Si no
 * cuadra, no se rechaza (el dinero ya entró o salió del cajón) ni hay 400 (Codex r3 H2: la cola nunca se traba por la autoría): queda
 * a nombre de la sesión, como hoy, y la bitácora dice a quién declaró el aparato y por qué no se aceptó. Founder: el efectivo sin red
 * va a nombre de quien lo hizo («A24», 19-oct). Una membresía dada de baja no firma (sin la ventana de 24 h de A24).
 *
 * hz:45c542ef:D4: con `firma` sí hay PRUEBA. Quien entró sin internet no tuvo sesión (y si le cambiaron el PIN o la dieron de baja ya no la
 * tendrá): su caja manda la credencial con que entró, que el SERVIDOR firmó para esa persona, este negocio y este aparato. Por eso vale
 * aunque hoy ya no pueda entrar: sólo dice quién contó ese dinero, no le abre nada. Vale igual para abrir y cerrar la caja.
 */
async function autorDelMovimiento(p: {
  venueId: string
  sesion: string
  /** El `staffId` crudo del cuerpo. */
  declarado: unknown
  firma?: unknown
  localId: string | null
  sid?: string
  /** `createdAt` = cuándo la creó el SERVIDOR: `openedAt` puede ser la hora del aparato (apertura sin red, Codex r4 #2). */
  caja: { createdAt: Date; closedAt: Date | null }
  llegada: Date
}): Promise<{ staffId: string; noAceptado?: string; visto?: string | null }> {
  const { declarado, sesion } = p
  // No vino (`undefined`, `null` o ""): la sesión, como siempre, sin nota. Cualquier otro texto que no sea un id es MALFORMADO (Codex r5).
  if (declarado === undefined || declarado === null || declarado === '') return { staffId: sesion }
  // Codex r4 #1: sólo un id con forma de id (un nulo `\u0000` truena en Postgres, en la consulta y en el jsonb de la bitácora). Lo demás
  // no se guarda: MALFORMADO, sin el texto.
  if (typeof declarado !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(declarado)) {
    return { staffId: sesion, noAceptado: 'MALFORMADO', visto: null }
  }
  if (declarado === sesion) return { staffId: sesion }
  const no = (motivo: string) => ({ staffId: sesion, noAceptado: motivo, visto: declarado })
  if (!p.localId) return no('SIN_LLAVE')
  const actual = p.sid ? await prisma.session.findUnique({ where: { id: p.sid }, select: { deviceId: true, createdAt: true } }) : null
  if (!actual?.deviceId) return no('SESION_SIN_APARATO')
  if (
    typeof p.firma === 'string' &&
    autorDeLaCredencialDeRelevo(p.firma, { venueId: p.venueId, deviceUid: actual.deviceId }) === declarado &&
    (await prisma.staff.findUnique({ where: { id: declarado }, select: { id: true } }))
  ) {
    return { staffId: declarado }
  }
  // Codex r2 #2: también la CUENTA (el SUPERADMIN la desactiva sin tocar sus sucursales).
  const activa = await prisma.staffVenue.findFirst({
    where: { venueId: p.venueId, staffId: declarado, active: true, staff: { active: true } },
    select: { id: true },
  })
  if (!activa) return no('NO_ACTIVO_EN_EL_NEGOCIO')
  const finDeLaCaja = p.caja.closedAt ?? p.llegada
  // Sin `venueId`: quien cambia de sucursal en el mismo aparato conserva su sesión (Codex r1). La membresía de arriba ya es de aquí.
  const estuvo = await prisma.session.findFirst({
    where: {
      staffId: declarado,
      deviceId: actual.deviceId,
      createdAt: { lte: actual.createdAt < finDeLaCaja ? actual.createdAt : finDeLaCaja },
      OR: [{ revokedAt: null }, { revokedAt: { gte: p.caja.createdAt } }],
      // hz:4e87da3e:D2 (Codex código r2 #6): también la de un relevo que aún no se usaba: esa persona tecleó su PIN en ESTE aparato.
    },
    select: { id: true },
  })
  return estuvo ? { staffId: declarado } : no('SIN_SESION_EN_EL_APARATO')
}

/** Lo que la bitácora dice cuando el aparato declaró a otra persona: quién lo subió, o por qué no se le creyó. Sin declaración, nada. */
const notaDeQuienSubio = (autor: Awaited<ReturnType<typeof autorDelMovimiento>>, sesion: string) =>
  autor.staffId !== sesion
    ? { subidoPor: sesion }
    : autor.noAceptado
      ? { autorDelAparato: autor.visto ?? null, autorNoAceptado: autor.noAceptado }
      : {}

/**
 * Registra un movimiento manual del cajero (ingreso o retiro), idempotente por `localId`.
 *
 * 🔴 EL PUNTO ENTERO ES EL REINTENTO. El caso real no es un cliente hostil: es la respuesta
 * que se pierde (WiFi del local, 502 del proxy, la app que se reinicia a media petición) y el
 * POS que reenvía el MISMO retiro. Sin llave eso era un SEGUNDO retiro; con ella el índice
 * `@@unique([venueId, localId])` lo bloquea y se devuelve el movimiento original.
 *
 * `createMany` + `skipDuplicates` en vez de `create`: con `create`, el choque lanza P2002 y el
 * cajero vería un error 500 por una operación que SÍ había funcionado — y volvería a teclearla.
 * Es el mismo patrón que ya usa `services/shared/cashDrawerPosting.ts` para lo que escribe el
 * servidor, para que haya UNA sola forma de escribir en esta tabla.
 *
 * GANA LA PRIMERA ESCRITURA: un reenvío con la misma llave y otro monto NO reescribe la fila.
 * Si pudiera, la idempotencia se convertiría en una puerta para mover dinero sin dejar rastro.
 */
async function recordManualDrawerEvent(type: 'PAY_IN' | 'PAY_OUT', params: PayInOutParams): Promise<DrawerEventResult> {
  const { venueId, amount, note } = params

  if (amount <= 0) {
    throw new BadRequestError('El monto debe ser mayor a 0')
  }

  // Se valida ANTES de tocar la base: una llave basura no puede llegar al índice único.
  const localId = normalizeLocalId(params.localId)
  const session = params.sessionId
    ? await prisma.cashDrawerSession.findFirst({
        where: { id: params.sessionId, venueId },
        select: { id: true, status: true, openedAt: true, createdAt: true, closedAt: true },
      })
    : await getOpenSession(venueId)
  if (!session) throw new NotFoundError('Esa caja no existe en este negocio')
  const amountDecimal = dollarsToDecimal(amount)

  // Quién autorizó (sólo retiros). El nombre sale de la membresía; se resuelve también en un reintento
  // para que la respuesta sea la misma, pero la bitácora sólo se escribe al crear.
  let authorizedBy: DrawerEventResult['authorizedBy'] = null
  if (type === 'PAY_OUT' && params.authorizedByStaffVenueId) {
    const sv = await prisma.staffVenue.findUnique({
      where: { id: params.authorizedByStaffVenueId },
      select: { staff: { select: { firstName: true, lastName: true } } },
    })
    const name = [sv?.staff?.firstName, sv?.staff?.lastName].filter(Boolean).join(' ').trim()
    authorizedBy = { id: params.authorizedByStaffVenueId, name: name || 'Gerente' }
  }

  // Encargo 921513 (founder 16-nov «A»): el movimiento que sube de la cola sin red guarda la hora en que se hizo en el aparato, dentro
  // de la vida de su caja. Sólo cuenta al CREAR: un reintento con la misma llave devuelve la fila de la primera escritura. Y sólo con
  // llave (la cola siempre la manda): sin ella, la caja cerrada relee «el último movimiento» por hora y una fecha atrás lo confundiría.
  const llegada = params.llegada ?? new Date()
  const horaDelAparato =
    localId && session.openedAt
      ? horaDelMovimientoDeLaCola(
          { createdAt: params.createdAt, edadMs: params.edadMs },
          { openedAt: session.openedAt, closedAt: session.closedAt ?? null },
          llegada,
        )
      : undefined
  const autor = await autorDelMovimiento({
    venueId,
    sesion: params.staffId,
    declarado: params.autorDelAparato,
    firma: params.firmaDelAutor,
    localId,
    sid: params.sid,
    caja: { createdAt: session.createdAt, closedAt: session.closedAt ?? null },
    llegada,
  })
  const staffId = autor.staffId
  const autorAjeno = staffId !== params.staffId
  /** El aparato declaró a otra persona (aceptada o no): su bitácora va en la MISMA transacción (Codex r2 #1 y r3 H3). */
  const conDeclaracion = autorAjeno || autor.noAceptado !== undefined
  // Con autor declarado aceptado, su nombre sale de su registro: el `staffName` del cuerpo puede ser el de quien sube.
  const staffName = await resolveMobileStaffName(staffId, staffId === params.staffId ? params.staffName : undefined)
  const notaDelAutor = notaDeQuienSubio(autor, params.staffId)

  const row = {
    sessionId: session.id,
    venueId,
    type,
    amount: amountDecimal,
    staffId,
    staffName,
    note: note || null,
    localId,
    ...(horaDelAparato ? { createdAt: horaDelAparato } : {}),
    ...(params.aparato ? { createdByDeviceUid: params.aparato } : {}),
  }

  const action = type === 'PAY_IN' ? 'CASH_DRAWER_PAY_IN' : 'CASH_DRAWER_PAY_OUT'

  // El actor de la bitácora es quien SUBE (la sesión), como siempre; el autor del aparato va en `data.autor`. Así su llave foránea
  // nunca depende de la autora declarada (Codex r2 #4: borrarla a media petición revertía el movimiento).
  const registroDelMovimiento = (entityId: string) => ({
    staffId: params.staffId,
    venueId,
    action,
    entity: 'CashDrawerEvent',
    entityId,
    data: {
      sessionId: session.id,
      amount: Number(amountDecimal),
      note,
      source: 'MOBILE',
      ...(authorizedBy ? { authorizedByStaffVenueId: authorizedBy.id, authorizedByName: authorizedBy.name } : {}),
      // Encargo 921513: lo que dijo el aparato y lo que se guardó (acotado a la caja), como la apertura N1.
      ...(horaDelAparato ? { horaDelAparato: params.createdAt, horaGuardada: horaDelAparato.toISOString() } : {}),
      ...(autorAjeno ? { autor: staffId } : {}),
      ...notaDelAutor,
    },
  })
  const auditar = (entityId: string) => logAction(registroDelMovimiento(entityId))

  // Sin llave: EXACTAMENTE el `create` de siempre. Las apps ya distribuidas no cambian de
  // camino ni de comportamiento — simplemente no ganan la protección (Postgres permite
  // varios NULL en un índice único, así que aquí no hay nada que deduplicar).

  // 🔴 Caja YA CERRADA (llega tarde desde la cola de un aparato): el dinero sí salió/entró del cajón,
  // así que el movimiento se acepta SOBRE ESA caja, bajo candado, marcado y sin mover su corte firmado (D1, C1).
  // Cargarlo a la caja abierta de hoy sería atribuirlo mal; rechazarlo, perderlo.
  if ((session as { status?: string }).status === 'CLOSED') {
    // hz:de3ca3e4:D1 (P2): entra a una caja cerrada (cerrada no se reabre): nace marcado como posterior al cierre.
    const posterior = { ...row, posteriorAlCierre: true }
    const result = await prisma.$transaction(async tx => {
      // naa08d0a (Codex r1 #3): antes que la caja, el candado del ciclo del turno del negocio, como «Corregir conteo» y el borrado del
      // turno. El borrado va turno → caja y esto va caja → turno: sin un candado común, Postgres aborta a uno de los dos (40P01).
      await lockShiftLifecycleForVenue(tx, venueId)
      await tx.cashDrawerSession.updateMany({ where: { id: session.id }, data: { updatedAt: new Date() } })
      // Sin llave, la fila es la que devuelve el `create` (Codex r4 #3: releer «el último del mismo tipo por fecha» podía tomar otra).
      const creado = localId ? null : await tx.cashDrawerEvent.create({ data: posterior })
      const inserted = localId ? await tx.cashDrawerEvent.createMany({ data: [posterior], skipDuplicates: true }) : { count: 1 }
      // ve-posteriores: eco por llave (venueId, localId) del movimiento recién escrito
      const stored = creado ?? (await tx.cashDrawerEvent.findFirst({ where: { venueId, localId } }))
      if (!stored) throw new InternalServerError('No se pudo confirmar el movimiento de caja')
      if (inserted.count > 0 && conDeclaracion) await writeLegacyActivityAuditTx(tx, registroDelMovimiento(stored.id))
      // hz:de3ca3e4:D1 (plan v11 C, C1): el corte firmado no se mueve. El movimiento queda marcado y su bitácora dice «llegó
      // después», en la MISMA transacción; `overShort` y `Shift.cashDifference` se quedan como los firmó la persona.
      if (inserted.count > 0) {
        await writeLegacyActivityAuditTx(tx, {
          staffId: params.staffId,
          venueId,
          action: 'CASH_DRAWER_EVENT_AFTER_CLOSE',
          entity: 'CashDrawerSession',
          entityId: session.id,
          data: { cause: type, eventId: stored.id, amount: Number(amountDecimal), source: 'MOBILE_OFFLINE_REPLAY', ...notaDelAutor },
        })
      }
      return { stored, created: inserted.count > 0 }
    })
    if (result.created && !conDeclaracion) auditar(result.stored.id)
    return { event: formatEvent(result.stored), created: result.created, authorizedBy }
  }
  // 🔴 P1 (Codex, 2ª auditoría): el movimiento MANUAL se colaba en una caja que el cierre acababa de
  // firmar. Mismo candado que la venta: dentro de la transacción se TOCA la fila con status='OPEN'
  // (UPDATE = candado de fila); si el cierre ya la marcó CLOSED, al re-evaluar no hay fila y el
  // movimiento se rechaza con el mismo "no hay caja abierta" que las apps ya conocen.
  const lockOrThrow = async (tx: Prisma.TransactionClient) => {
    const lock = await tx.cashDrawerSession.updateMany({ where: { id: session.id, status: 'OPEN' }, data: { updatedAt: new Date() } })
    if (!lock || lock.count === 0) throw new NotFoundError('No hay una caja abierta')
  }
  if (!localId) {
    const event = await prisma.$transaction(async tx => {
      await lockOrThrow(tx)
      const creado = await tx.cashDrawerEvent.create({ data: row })
      // Codex r3 H3: la nota de lo que declaró el aparato no puede perderse si el proceso cae tras el commit.
      if (conDeclaracion) await writeLegacyActivityAuditTx(tx, registroDelMovimiento(creado.id))
      return creado
    })
    if (!conDeclaracion) auditar(event.id)
    return { event: formatEvent(event), created: true, authorizedBy }
  }
  const result = await prisma.$transaction(async tx => {
    await lockOrThrow(tx)
    const inserted = await tx.cashDrawerEvent.createMany({ data: [row], skipDuplicates: true })
    if (inserted.count > 0 && conDeclaracion) {
      // ve-posteriores: búsqueda por llave (¿ya existe este movimiento?)
      const nuevo = await tx.cashDrawerEvent.findFirst({ where: { venueId, localId }, select: { id: true } })
      if (nuevo) await writeLegacyActivityAuditTx(tx, registroDelMovimiento(nuevo.id))
    }
    return inserted
  })
  // ve-posteriores: eco por llave del reintento
  const stored = await prisma.cashDrawerEvent.findFirst({ where: { venueId, localId } })

  if (!stored) {
    // No debería ocurrir: o lo acabamos de insertar, o ya estaba. Si la relectura falla no
    // podemos devolverle al POS la fila que tiene que adoptar, y mentir con una fila
    // inventada sería peor: se responde error y el reintento vuelve a deduplicar.
    logger.error('❌ [CASH-DRAWER] Movimiento guardado pero imposible de releer por su llave', { venueId, localId, type })
    throw new InternalServerError('No se pudo confirmar el movimiento de caja')
  }

  const created = result.count > 0

  if (created) {
    if (!conDeclaracion) auditar(stored.id)
  } else {
    // Ni auditoría nueva ni fila nueva: el movimiento es el mismo de antes.
    logger.info('💵 [CASH-DRAWER] Movimiento manual ya registrado (reintento) — se devuelve el original, no se duplica', {
      venueId,
      sessionId: session.id,
      type,
      localId,
      eventId: stored.id,
    })
  }

  return { event: formatEvent(stored), created, authorizedBy }
}

/**
 * Add a pay-in event (cash added to drawer). Idempotente por `localId` — ver
 * `recordManualDrawerEvent`.
 */
export async function payIn(params: PayInOutParams): Promise<DrawerEventResult> {
  return recordManualDrawerEvent('PAY_IN', params)
}

// ============================================================================
// PAY OUT
// ============================================================================

/**
 * ¿Ya está registrado el retiro con esta llave? (`@@unique([venueId, localId])`). Lo usa el atajo
 * `devolverRetiroYaRegistrado`: reconocer un retiro ya guardado no depende de que la autorización siga viva.
 */
export async function buscarRetiroPorLlave(venueId: string, localId: string) {
  // ve-posteriores: eco por llave del reintento
  const stored = await prisma.cashDrawerEvent.findFirst({ where: { venueId, localId, type: CashDrawerEventType.PAY_OUT } })
  return stored ? formatEvent(stored) : null
}

/**
 * Add a pay-out event (cash removed from drawer). Idempotente por `localId` — ver
 * `recordManualDrawerEvent`.
 */
export async function payOut(params: PayInOutParams): Promise<DrawerEventResult> {
  return recordManualDrawerEvent('PAY_OUT', params)
}

// ============================================================================
// CLOSE SESSION
// ============================================================================

interface CloseSessionParams {
  /** Id de la caja que el aparato cerró (cola offline). Si ya no es la abierta, 404 en vez de cerrar otra. */
  sessionId?: string | null
  venueId: string
  staffId: string
  staffName: string
  actualAmount: number // dollars
  note?: string
  /**
   * 🔴 LLAVE del cierre (hz:de3ca3e4:D1), OPCIONAL y ADITIVA, como la de la apertura. Se guarda en el evento CLOSE. Con `sessionId`,
   * un cierre que llega sobre una caja YA cerrada deja de ser el 404 que obligaba al POS a adivinar: si el CLOSE trae ESTA llave es el
   * reintento del mismo cierre (200 `reintento: true`, sin crear nada); si no, la cerró otro (409 `CAJA_YA_CERRADA`). Ninguno lleva
   * importes (contrato v3, ver `cierreYaHecho`). Sin llave (apps viejas), todo igual que siempre: ellas clasifican un 409 como rechazo y nunca lo reciben.
   */
  localId?: string | null
  /** hz:45c542ef:D4: quién contó y cerró en el aparato (`autorDelMovimiento`). Ausente = la sesión, como siempre. */
  autorDelAparato?: unknown
  firmaDelAutor?: unknown
  sid?: string
}

/**
 * Contrato v3 (hz:de3ca3e4:D1): la caja `sessionId` de ESTA sucursal ya no está abierta y el aparato mandó llave. ¿Fue su propio
 * cierre o el de otro? Lo dice el evento con esa llave, el único `(venueId, localId)`. Sólo lee: ni crea, ni recalcula, ni escribe
 * bitácora, y no devuelve importes (el POS cierra con los suyos; un corte «exacto» desde aquí era la fuente de las rondas 1 y 2).
 *   · su CLOSE en esta caja → 200 de reintento `{ sessionId, status, closedAt, reintento: true }`;
 *   · otro cierre (otro aparato, la TPV, el panel o el automático) → 409 `CAJA_YA_CERRADA` con `{ sessionId, closedAt, cierreAutomatico }`;
 *   · caja inexistente u otra sucursal → el 404 de siempre;
 *   · caja abierta (sólo tras el choque del único: la llave ya la usó otro movimiento) → 400, como antes.
 */
/**
 * Codex llave-r3 #1: el cierre son dos commits (cajón, luego turno). Si el reintento confirmara con el turno todavía OPEN, el POS
 * mandaría «Abrir caja» y la apertura REUSARÍA el turno de la caja vieja. Antes de confirmar, el reintento corre el MISMO cierre del
 * turno que el primer envío (`cerrarTurnoDeCaja`, que es idempotente: un turno ya CLOSING o CLOSED no se toca, y la apertura rechaza
 * uno CLOSING). Sólo con la liga de la gaveta: sin ella no se sabe qué turno es, y cerrar «el abierto» podría cerrar el de otra caja.
 * Si aun así el turno sigue OPEN, no se confirma: el POS recibe un error y reintenta.
 */
/**
 * Codex llave-r4 #2: `CLOSING` no es «cerrado» (el vigilante o un fallo lo devuelven a `OPEN`), así que el 200 sólo sale con el turno
 * `CLOSED`. Si está `CLOSING`, se relee hasta `ESPERA_DEL_TURNO_MS`; si no llega a `CLOSED` (o vuelve a `OPEN`), 500 y el POS reintenta.
 * Codex llave-r4 #7: el cierre del turno lo firma quien cerró la GAVETA (igual que la reparación de `parejaDeCierre`), no la sesión
 * que reenvió la petición.
 */
const ESPERA_DEL_TURNO_MS = 5000
async function terminarElTurnoDeEsteCierre(
  venueId: string,
  caja: {
    id: string
    shiftId: string | null
    actualAmount: Decimal | null
    overShort: Decimal | null
    closingNote: string | null
    closedByStaffId: string | null
    closedByName: string | null
  },
) {
  if (!caja.shiftId || caja.actualAmount == null) return
  const estado = async () =>
    (await prisma.shift.findFirst({ where: { id: caja.shiftId!, venueId }, select: { status: true } }))?.status ?? 'CLOSED'
  let turno = await estado()
  if (turno === 'OPEN') {
    await cerrarTurnoDeCaja({
      venueId,
      staffId: caja.closedByStaffId,
      staffName: caja.closedByName,
      source: 'CAJA_MOVIL',
      yaCerrado: { cashDrawerSessionId: caja.id },
      conteo: new Prisma.Decimal(caja.actualAmount.toFixed(2)),
      // El esperado que firmó la gaveta (contado − su diferencia), como el que mandó el primer envío.
      esperadoDelCajon: caja.overShort != null ? new Prisma.Decimal(caja.actualAmount.minus(caja.overShort).toFixed(2)) : null,
      shiftIdDeLaGaveta: caja.shiftId,
      note: caja.closingNote,
    })
    turno = await estado()
  }
  const hasta = Date.now() + ESPERA_DEL_TURNO_MS
  while (turno === 'CLOSING' && Date.now() < hasta) {
    await new Promise(r => setTimeout(r, 250))
    turno = await estado()
  }
  if (turno !== 'CLOSED') throw new InternalServerError('Esta caja todavía se está cerrando; vuelve a intentar')
}

/**
 * hz:211a4ce9:D4 — ¿esta llave ya cerró ESTA caja? Es la parte de `cierreYaHecho` que no depende de quién pregunta: la usa
 * `esCierreYaGuardado`, el gancho que `checkPermission` corre sólo cuando el permiso dice «no». Un cierre que el SERVIDOR ya guardó
 * se reconoce aunque a la cajera le hayan quitado el permiso entre el envío y el reintento (como la idempotencia de Stripe: la llave
 * ya aplicada contesta su resultado, no vuelve a autorizarse). Dos pasos: primero se LEE (si falla, el 500 de «no se pudo verificar»
 * de `checkPermission`) y después se termina el turno (si falla, el 500 de siempre); en los dos casos el POS reintenta:
 *   · `cierrePropioYaGuardado` sólo LEE: la caja si la llave cerró ESA caja de ESA sucursal; si no (otra llave, caja abierta, otra
 *     sucursal), `null` y queda el 403.
 *   · `confirmarReintentoDelCierre` termina el turno de ESE cierre antes de confirmar (`terminarElTurnoDeEsteCierre`), igual que el
 *     reintento de siempre: es la segunda mitad del mismo cierre ya autorizado, no una escritura nueva.
 */
const SELECT_CAJA_DEL_CIERRE = {
  id: true,
  cashRegisterId: true,
  status: true,
  closedAt: true,
  actualAmount: true,
  overShort: true,
  closedByStaffId: true,
  closedByName: true,
  closingNote: true,
  shiftId: true,
} as const
type CajaDelCierre = Prisma.CashDrawerSessionGetPayload<{ select: typeof SELECT_CAJA_DEL_CIERRE }>

export async function cierrePropioYaGuardado(venueId: string, sessionId: string, localId: string): Promise<CajaDelCierre | null> {
  // ve-posteriores: búsqueda por llave de la apertura o el cierre ya hechos
  const evento = await prisma.cashDrawerEvent.findFirst({ where: { venueId, localId }, select: { sessionId: true, type: true } })
  if (evento?.type !== 'CLOSE' || evento.sessionId !== sessionId) return null
  const caja = await prisma.cashDrawerSession.findFirst({ where: { id: sessionId, venueId }, select: SELECT_CAJA_DEL_CIERRE })
  return caja?.status === 'CLOSED' ? caja : null
}

export async function confirmarReintentoDelCierre(venueId: string, caja: CajaDelCierre) {
  await terminarElTurnoDeEsteCierre(venueId, caja)
  const closedAt = caja.closedAt ? caja.closedAt.toISOString() : null
  // `cashRegisterId` (aditivo, S3): de qué caja es, para la foto de hoy que viaja al lado.
  return { sessionId: caja.id, cashRegisterId: caja.cashRegisterId, status: 'CLOSED' as const, closedAt, reintento: true as const }
}

/** Los dos pasos juntos (la prueba contra Postgres): el reintento si la llave cerró esta caja, `null` si no. */
export async function reintentoDelMismoCierre(venueId: string, sessionId: string, localId: string) {
  const caja = await cierrePropioYaGuardado(venueId, sessionId, localId)
  return caja ? confirmarReintentoDelCierre(venueId, caja) : null
}

async function cierreYaHecho(venueId: string, sessionId: string, localId: string) {
  const caja = await prisma.cashDrawerSession.findFirst({
    where: { id: sessionId, venueId },
    select: {
      id: true,
      cashRegisterId: true,
      status: true,
      closedAt: true,
      actualAmount: true,
      overShort: true,
      closedByStaffId: true,
      closedByName: true,
      closingNote: true,
      shiftId: true,
    },
  })
  if (!caja) throw new NotFoundError('No hay una caja abierta')
  if (caja.status !== 'CLOSED') {
    throw new BadRequestError('Esa llave de cierre ya se usó en otro movimiento de caja', 'CASH_DRAWER_CLOSE_LOCAL_ID_REUSED')
  }
  const closedAt = caja.closedAt ? caja.closedAt.toISOString() : null
  // ve-posteriores: búsqueda por llave de la apertura o el cierre ya hechos
  const evento = await prisma.cashDrawerEvent.findFirst({ where: { venueId, localId }, select: { sessionId: true, type: true } })
  if (evento?.type === 'CLOSE' && evento.sessionId === caja.id) {
    await terminarElTurnoDeEsteCierre(venueId, caja)
    return { sessionId: caja.id, cashRegisterId: caja.cashRegisterId, status: 'CLOSED' as const, closedAt, reintento: true as const }
  }
  throw new ConflictError('Esta caja ya se cerró en otro aparato o desde el panel', 'CAJA_YA_CERRADA', {
    corte: { sessionId: caja.id, closedAt, cierreAutomatico: isAutoClosedSession(caja) },
    // S3: de qué caja es (fuera de `corte`, que el POS ya lee con su forma de siempre), para la foto de hoy.
    cashRegisterId: caja.cashRegisterId,
  })
}

/**
 * Cierra la caja desde la tablet — la puerta del POS móvil (`POST /mobile/…/cash-drawer/close`).
 *
 * 🔴 **Desde la Task 5 (3-sep-2026) esta ruta NO cierra sólo el cajón: cierra EL TURNO DE CAJA DEL
 * NEGOCIO**, que es un solo gesto con dos registros ligados (`cerrarTurnoDeCaja` en
 * `shared/turnoDeCaja.ts`). Antes `closeSession` no tocaba el `Shift` —cero referencias—, así que
 * el turno seguía abierto hasta el relevo de la mañana siguiente, sus totales seguían creciendo con
 * las ventas del cajero siguiente, y la PAX no se enteraba de nada porque el aviso `shift closed`
 * sólo lo emite el cierre del turno.
 *
 * **Quien llama sigue siendo la ruta de SIEMPRE**: Android e iOS reciben el gesto único sin
 * actualizarse. La respuesta conserva EXACTAMENTE los campos de hoy MÁS `shiftId` (aditivo y
 * opcional; una app instalada no puede notar un campo que no lee).
 *
 * 🔴 El ORDEN es la garantía: la gaveta se cierra y se commitea PRIMERO —el cajero ya contó y ese
 * dinero ya está firmado—, y sólo después se cierra el turno. Un fallo en la segunda mitad jamás
 * convierte un cierre bueno en un error en el mostrador.
 *
 * 🔴 **Lo que ese fallo deja NO es «lo de hoy», y este comentario lo afirmaba hasta el 3-sep-2026**
 * (auditoría de Codex). Con la apertura ya unificada, el turno que sobrevive a su gaveta lo REUSA
 * la cajera de la tarde —`abrirTurnoDeCaja` sólo releva turnos de un día de negocio ANTERIOR— y
 * acaba firmando dos arqueos con los totales del día entero. Por eso el fallo no se tolera: se
 * deja REPARABLE (`asegurarLaLiga`, abajo) y lo completa `cash-close-pair-reconciler`.
 */
export async function closeSession(params: CloseSessionParams) {
  const { venueId, actualAmount, note } = params

  if (actualAmount < 0) {
    throw new BadRequestError('El monto no puede ser negativo')
  }
  const localId = normalizeLocalId(params.localId)
  // Con llave e id de caja, «ya no está abierta» lo resuelve `cierreYaHecho` (200 reintento / 409 otro / 404); sin llave, el 404 de siempre.
  // La concurrencia la deciden el CAS sobre `status` y el único `(venueId, localId)`: sin candados aparte.
  const conLlave = localId && params.sessionId ? { sessionId: params.sessionId, localId } : null

  // Varias cajas (D-M17b, vc-r1 #6): con `sessionId` se cierra ESA gaveta (la que el aparato contó), aunque el aparato ya esté en
  // otra caja; sin él (apps viejas), la abierta de la caja del aparato (para ellas, siempre la principal).
  const session = await prisma.cashDrawerSession.findFirst({
    where: params.sessionId
      ? { id: params.sessionId, venueId, status: 'OPEN' }
      : sesionAbiertaWhere(venueId, await cajaDeLaPeticion(prisma, venueId)),
    // 🔴 `startingAmount` viene de SU COLUMNA. Derivarlo del primer evento `OPEN` hacía que
    // el fondo de caja dependiera de una fila que el propio cliente podía insertar por
    // `/sync`, y que además ordenaba por una fecha suya: un `OPEN` de $0 antedatado borraba
    // el fondo real del esperado y le inventaba al cajero un sobrante del tamaño del fondo.
    // Es la misma columna que leen el dashboard, el turno de la PAX y `cashDrawerPosting`,
    // así que los cuatro dicen por fin el mismo número.
    //
    // `shiftId`: a qué turno pertenece ESTA gaveta. Sin él, el cierre unificado sólo sabría que
    // había una gaveta abierta, no que su turno siga siendo el abierto — y un cierre encolado que
    // se reproduce tarde cerraría el turno equivocado con este conteo.
    select: { id: true, startingAmount: true, shiftId: true, cashRegisterId: true, createdAt: true },
  })
  if (!session) {
    if (conLlave) return cierreYaHecho(venueId, conLlave.sessionId, conLlave.localId)
    // 🔴 P1 (Codex, 2ª auditoría): un cierre ENCOLADO que llega tarde, con el id de SU caja ya cerrada, nunca cierra otra con el
    // conteo de la vieja: el mismo 404, que el aparato entiende como «esa ya no está abierta».
    throw new NotFoundError('No hay una caja abierta')
  }
  const actualDecimal = dollarsToDecimal(actualAmount)
  // Quién contó: la sesión, o la persona que declara el aparato si se puede comprobar (la cola sin red la entrega otra).
  const autor = await autorDelMovimiento({
    venueId,
    sesion: params.staffId,
    declarado: params.autorDelAparato,
    firma: params.firmaDelAutor,
    localId,
    sid: params.sid,
    caja: { createdAt: session.createdAt, closedAt: null },
    llegada: new Date(),
  })
  const staffId = autor.staffId
  const autorAjeno = staffId !== params.staffId
  const conDeclaracion = autorAjeno || autor.noAceptado !== undefined
  const staffName = await resolveMobileStaffName(staffId, autorAjeno ? undefined : params.staffName)
  const registroDelCierre = (expectedAmount: number, overShort: number) => ({
    staffId: params.staffId,
    venueId,
    action: 'CASH_DRAWER_CLOSED',
    entity: 'CashDrawerSession',
    entityId: session.id,
    data: {
      expectedAmount,
      actualAmount: Number(actualDecimal),
      overShort,
      source: 'MOBILE',
      ...(autorAjeno ? { autor: staffId } : {}),
      ...notaDeQuienSubio(autor, params.staffId),
    },
  })

  // ── El registro durable del gesto, ANTES del primer commit ────────────────────────────────
  //
  // 🔴 Este cierre son DOS commits, y si el proceso muere en medio lo que queda NO «degrada a lo de
  // hoy»: con la apertura ya unificada, el turno que sobrevive a su gaveta lo REUSA la cajera de la
  // tarde y acaba firmando dos arqueos con los totales del día entero (mezcla jornadas). El barrido
  // `cash-close-pair-reconciler` repara eso, pero sólo puede si la gaveta dice de QUÉ turno era:
  // emparejarlas por reloj es justo lo que mezclaría las jornadas (la forma real de producción es
  // una caja abierta a las 07:38 y un turno a las 08:12).
  //
  // Casi siempre no hace nada —desde la Task 4 la apertura ya deja los dos registros ligados—, así
  // que sólo cuesta consultas cuando la liga de verdad falta. Y nunca lanza: si no se puede ligar,
  // la pareja queda como hoy y el barrido la reporta en vez de repararla.
  let turnoParaLigar: string | null = null
  if (!session.shiftId) {
    // 🔴 El `catch` no puede ser mudo: lo que se pierde aquí no es una consulta, es la
    // REPARABILIDAD de este cierre — sin la liga, la pareja partida ni siquiera se puede ver
    // (`buscarParejasAMedias` filtra `shiftId: { not: null }`). Se traga el error para no tumbar un
    // cierre bueno, pero se dice.
    // Varias cajas (vc-r2 #5): el turno de la caja de ESTA gaveta.
    const turno = await cajaDeLaFila(prisma, venueId, session.cashRegisterId)
      .then(caja => turnoAbiertoDeLaCaja(prisma, venueId, caja))
      .catch(error => {
        logger.warn('💵 [CASH-DRAWER] no se pudo resolver el turno abierto; este cierre queda sin liga y sin reparación', {
          venueId,
          sessionId: session.id,
          error: error instanceof Error ? error.message : String(error),
        })
        return null
      })
    // Con llave, la liga va DENTRO de la transacción y después de ganar el CAS (Codex llave-r1 #4): si otro cierre gana la caja en
    // este hueco, el intento que pierde no escribe nada. Sin llave, como siempre.
    if (turno && conLlave) turnoParaLigar = turno.id
    else if (turno) await asegurarLaLiga(prisma, venueId, turno.id, session.id)
  }

  // Fase 4: el cierre es UNA transacción con CAS. Antes era leer → calcular → actualizar en
  // tres pasos sueltos: una venta que entrara entre "leer" y "escribir" dejaba el `overShort`
  // obsoleto, y dos cierres simultáneos se pisaban y creaban dos eventos CLOSE. Ahora:
  //   · los eventos se leen DENTRO de la tx (lo que ella ve es lo que se firma);
  //   · el `updateMany where status='OPEN'` es el candado: quien pierde la carrera no
  //     actualiza nada y recibe el mismo "no hay caja abierta" que ya conocen las apps;
  //   · el CLOSE se crea sólo si el CAS ganó.
  const cierre = await prisma
    .$transaction(async tx => {
      // 🔴 P1 (Codex 27-ago): el CAS va PRIMERO. El UPDATE toma el candado de la fila; un cobro que
      // quiera sumar al cajón (createEventUnderSessionLock, con `status='OPEN'`) se queda esperando
      // y al re-evaluar ya no encuentra la caja abierta. Sólo entonces se leen los eventos: lo que
      // se lee bajo el candado es exactamente lo que se firma.
      // Task 7 (barrido antes de cada firma, vc-r3 #2): `FOR UPDATE` de la caja abierta → lo cobrado antes de abrir → CAS. Si el CAS
      // pierde, la transacción entera (barrido incluido) se descarta; si gana, «Debe haber» ya lo incluye.
      await adoptarAntesDeFirmar(tx, venueId, session.id)
      // 🔴 Ronda 6 (founder, dirección B: «sólo firma el primero que empezó a cerrar»). Si la TPV (u otro cierre del turno) ya reclamó el
      // turno de esta gaveta, ese cierre es el dueño y este conteo no se firma. Ronda 7 (Codex vc-codigo-r6 #1): mientras la gaveta siga
      // SIN firmar, eso todavía no es final (ese cierre puede fallar y soltar el turno): 409 `SHIFT_CLOSE_IN_PROGRESS`, con llave y sin
      // ella, que el POS desde 2.22 reintenta sin sacar el conteo de su cola. Su reintento cierra con su conteo si el otro soltó el turno
      // (o el vigilante lo reabre a los 5 min, `shift-close-watchdog`), o recibe `CAJA_YA_CERRADA` si el otro ya firmó. Si la gaveta ya
      // no está abierta (la firmó otro mientras esperaba su candado), el CAS de abajo pierde y lo dice `cierreYaHecho`.
      const turnoDeLaGaveta = session.shiftId ?? turnoParaLigar
      if (
        turnoDeLaGaveta &&
        (await tx.shift.count({ where: { id: turnoDeLaGaveta, venueId, status: 'CLOSING', endTime: null } })) &&
        (await tx.cashDrawerSession.count({ where: { id: session.id, venueId, status: 'OPEN' } }))
      ) {
        throw new ConflictError(
          'Otro aparato está cerrando esta caja. Tu conteo sigue guardado y se manda solo.',
          'SHIFT_CLOSE_IN_PROGRESS',
        )
      }
      const closedAt = new Date()
      const won = await tx.cashDrawerSession.updateMany({
        where: { id: session.id, venueId, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          closedByStaffId: staffId,
          closedByName: staffName,
          closedAt,
          actualAmount: actualDecimal,
          closingNote: note || null,
        },
      })
      // Perdió la carrera: con llave lo resuelve `cierreYaHecho` fuera de la tx (el ganador ya commiteó su CLOSE); sin llave, 404.
      if (won.count !== 1) {
        if (conLlave) return null
        throw new NotFoundError('No hay una caja abierta')
      }
      if (turnoParaLigar) {
        // Un P2002 aquí (otra gaveta se liga a ese turno en ese instante) abortaría la tx del cierre entera; `asegurarLaLiga` se lo traga
        // y con el SAVEPOINT se deshace sólo la liga: la caja se cierra igual, sin liga, como cuando falla fuera.
        await tx.$executeRaw`SAVEPOINT liga_de_la_gaveta`
        if (!(await asegurarLaLiga(tx, venueId, turnoParaLigar, session.id))) await tx.$executeRaw`ROLLBACK TO SAVEPOINT liga_de_la_gaveta`
      }
      const events = await tx.cashDrawerEvent.findMany({ where: { sessionId: session.id, ...DEL_CORTE }, orderBy: { createdAt: 'asc' } })
      const startingAmount = session.startingAmount
      const expected = calculateExpectedAmount({ startingAmount, events })
      const diff = Number(actualDecimal) - expected
      await tx.cashDrawerSession.update({ where: { id: session.id }, data: { overShort: new Decimal(diff.toFixed(2)) } })
      // hz:de3ca3e4:D1 (plan v12 §6, B8): «Métodos de pago» del corte, en la MISMA transacción que firma.
      await guardarFotoDelDesglose(tx, venueId, session.id, closedAt)
      await tx.cashDrawerEvent
        .create({
          data: { sessionId: session.id, venueId, type: 'CLOSE', amount: actualDecimal, staffId, staffName, note: note || null, localId },
        })
        .catch((error: unknown) => {
          // La llave ya la usó otro movimiento (defecto del cliente): 400 legible, como la apertura; nunca un 500 del índice.
          if (esChoqueDelUnico(error, UNICO_LLAVE_DEL_EVENTO)) {
            throw new BadRequestError('Esa llave de cierre ya se usó en otro movimiento de caja', 'CASH_DRAWER_CLOSE_LOCAL_ID_REUSED')
          }
          throw error
        })
      // Como en los movimientos: lo que declaró el aparato no se pierde si el proceso cae tras el commit.
      if (conDeclaracion) await writeLegacyActivityAuditTx(tx, registroDelCierre(expected, diff))
      // hz:de3ca3e4:D1 (salida A, S1): la gaveta se cerró en ESTA transacción; el número de las cajas sube como última escritura.
      const version = await subirVersionDeCajas(tx, venueId)
      const closed = await tx.cashDrawerSession.findUnique({
        where: { id: session.id },
        include: { events: eventosDelCorte({ orderBy: { createdAt: 'desc' } }) },
      })
      if (!closed) throw new NotFoundError('No hay una caja abierta')
      return { closedSession: closed, expectedAmount: expected, overShort: diff, versionDeLaOperacion: version.toString() }
    })
    .catch((error: unknown) => {
      // Con llave, el choque del único en `(venueId, localId)` ya deshizo la tx (la caja sigue como estaba): se relee FUERA de ella.
      if (conLlave && error instanceof BadRequestError && error.code === 'CASH_DRAWER_CLOSE_LOCAL_ID_REUSED') return null
      throw error
    })
    .finally(() => olvidarCajasAbiertas(venueId)) // tras el commit (o su fallo): el siguiente sondeo ve la caja cerrada
  if (!cierre) {
    if (!conLlave) throw new NotFoundError('No hay una caja abierta')
    return cierreYaHecho(venueId, conLlave.sessionId, conLlave.localId)
  }
  const { closedSession, expectedAmount, overShort, versionDeLaOperacion } = cierre

  if (!conDeclaracion) logAction(registroDelCierre(expectedAmount, overShort))

  // ── La otra mitad del gesto: el turno de caja del negocio ──────────────────────────────────
  //
  // 🔴 Va con el conteo Y con el ESPERADO que se acaba de calcular sobre los eventos de ESTA
  // gaveta. Sin el esperado, el turno lo recalcularía con su propia fórmula
  // (`startingCash + ventas en efectivo`), que es ciega a los retiros: un `PAY_OUT` de $50 le
  // firmaría al cajero un faltante de $50 que la gaveta acaba de decir que no existe.
  //
  // Fuera de la transacción y en try/catch: el cierre de la gaveta YA está commiteado.
  let shiftId: string | null = null
  try {
    const cierre = await cerrarTurnoDeCaja({
      venueId,
      staffId,
      staffName,
      source: 'CAJA_MOVIL',
      yaCerrado: { cashDrawerSessionId: session.id },
      // ⚠️ Siempre hay conteo por esta puerta: el controlador devuelve 400 si falta `actualAmount`.
      // Y contar CERO es un conteo REAL — una gaveta vacía con $2,950 esperados es un faltante de
      // $2,950—, por eso viaja el `Decimal` tal cual y nunca detrás de un `&&`.
      conteo: new Prisma.Decimal(actualDecimal.toFixed(2)),
      esperadoDelCajon: new Prisma.Decimal(expectedAmount.toFixed(2)),
      // 🔴 Se RELEE de la fila ya cerrada, no del `session` de arriba (revisión del 5-sep-2026):
      // cuando la gaveta llegó SIN liga, `asegurarLaLiga` acaba de escribir `shiftId` en la base,
      // pero `session.shiftId` en memoria seguía en null — y con null la guarda de pertenencia de
      // `cerrarElTurnoDeLaGaveta` no dispara nunca: si entre el commit de la gaveta y este punto
      // otro aparato relevó el turno, se le firmaba al turno NUEVO el conteo y el esperado del
      // viejo. `closedSession` viene de un `findUnique` sin `select`, así que trae la liga real.
      // (No `turno.id`: `asegurarLaLiga` devuelve false y NO escribe si otra gaveta ya tiene ese
      // turno; sólo la relectura dice la verdad.)
      shiftIdDeLaGaveta: closedSession.shiftId ?? session.shiftId,
      note: note || null,
    })
    shiftId = cierre.shiftCerradoId ?? null
  } catch (error) {
    logger.error('💵 [CASH-DRAWER] La caja se cerró pero el turno del negocio no; queda abierto', {
      venueId,
      sessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  // 🔴 El cierre YA se guardó: tumbar la respuesta por una ayuda de la fusión le diría al POS que no cerró, y su reintento recibiría
  // «No hay una caja abierta». Aquí (sólo aquí) la falla de las llaves se tolera y la caja cerrada sale sin el campo.
  const llaves = await llavesDeLosCobros(venueId, closedSession.events).catch(error => {
    logger.warn('💵 [CASH-DRAWER] La caja se cerró pero no se pudieron leer las llaves de los cobros; sale sin ellas', {
      venueId,
      sessionId: closedSession.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return new Map<string, DatosDelCobro>()
  })
  // `shiftId` es ADITIVO: el turno que este cierre cerró, o `null` si no había ninguno abierto.
  // hz:de3ca3e4:D1 (plan v11 C): recién firmada, nada pudo llegar después todavía: «Llegó después» va vacío (con su forma).
  return { ...formatSession(closedSession, false, llaves, NADA_LLEGO_DESPUES(closedSession.overShort)), shiftId, versionDeLaOperacion }
}

// ============================================================================
// HISTORY
// ============================================================================

/**
 * Get closed cash drawer sessions (history).
 * B9 (opcional): `sesionId` = sólo esa sesión; con `llegoDespuesCursor` (su `llegoDespuesSiguiente`), la página siguiente de «Llegó después».
 */
export async function getHistory(
  venueId: string,
  page: number = 1,
  pageSize: number = 20,
  { sesionId, llegoDespuesCursor }: { sesionId?: string; llegoDespuesCursor?: string } = {},
) {
  const skip = (page - 1) * pageSize

  const [sessions, total] = await Promise.all([
    prisma.cashDrawerSession.findMany({
      where: { venueId, status: 'CLOSED', ...(sesionId ? { id: sesionId } : {}) },
      include: { events: eventosDelCorte({ orderBy: { createdAt: 'asc' } }) },
      orderBy: [{ closedAt: 'desc' }, { id: 'desc' }],
      skip,
      take: pageSize,
    }),
    prisma.cashDrawerSession.count({
      where: { venueId, status: 'CLOSED', ...(sesionId ? { id: sesionId } : {}) },
    }),
  ])

  // D23: los pagos de toda la página se leen juntos, no caja por caja.
  const llaves = await llavesDeLosCobros(
    venueId,
    sessions.flatMap(s => s.events),
  )
  // hz:de3ca3e4:D1 (plan v11 C, B9): lo que llegó después de firmar, aparte y debajo del corte; una página propia por sesión.
  const tardios = await llegoDespuesDe(prisma, venueId, sessions, { sesionId, cursor: llegoDespuesCursor })
  return {
    sessions: sessions.map(s => formatSession(s, false, llaves, tardios.get(s.id) ?? NADA_LLEGO_DESPUES(s.overShort))),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  }
}

// ============================================================================
// TENDER BREAKDOWN (payments by method for the corte / Z-report)
// ============================================================================

/**
 * Payments grouped by tender for a time window — the authoritative source for
 * the corte de caja's "Desglose por método de pago" (the drawer only tracks
 * CASH physically, so card/other totals must come from the payment records).
 * Sums amount + tip per COMPLETED payment (refunds ride as negative COMPLETED
 * payments, so the signed sum auto-nets them). Window = the drawer session's
 * [openedAt, closedAt || now].
 */
/**
 * 🔴 Tope del rango (revisión del 5-sep-2026). Mientras el único consumidor fue el corte del
 * día de Android/iOS, la ventana la acotaba la propia sesión de caja. El reporte de la PAX usa el
 * MISMO endpoint con «últimos 90 días» o un rango libre, así que el rango se acota aquí y no se
 * confía en el llamador: sin tope, un `CUSTOM` de un año materializaba cada cobro del venue.
 * 92 días cubre el reporte de 90 con el margen de meses largos (mismo tope que asistencia).
 */
export const TENDER_BREAKDOWN_MAX_DIAS = 92

/** ponytail: tope de movimientos de UNA sesión que dicen qué adoptó antes de abrir (ventas de esa mañana y reembolsos). */
const MAX_ADOPTADOS_POR_SESION = 2000

/**
 * El alcance del desglose (D-M17d). Con `sesionId`: los pagos de SU caja que llegaron en `[openedAt, closedAt]` más los que esa sesión
 * adoptó antes de abrir (los ids salen de sus movimientos; el importe, del pago). Sin él, desde la TPV: todo (sus «Reportes»);
 * desde un POS: sólo la caja del que llama (app vieja o sin aparato = la principal). Los movimientos del cajón nunca alimentan las ventas.
 */
export async function alcanceDelDesglose(
  venueId: string,
  from: Date,
  to: Date,
  sesionId?: string,
): Promise<{ where: Prisma.PaymentWhereInput; from: Date; to: Date }> {
  const base = { venueId, status: 'COMPLETED' as const }
  if (!sesionId) {
    // Sale en el mismo ticket que su «Resumen»: los dos por la hora real del cobro (hz:3f3a16d1:D7). Una caja, abajo, va por la llegada.
    if (getContext()?.terminalSerial) return { where: dondeHoraRealEntre(base, from, to), from, to }
    const caja = await cajaDeLaPeticion(prisma, venueId)
    // «Ninguna» no tiene corte propio: lee la principal, como una app vieja.
    const cashRegisterId = caja.tipo === 'EXTRA' ? caja.id : null
    return { where: { ...base, cashRegisterId, sinCaja: false, createdAt: { gte: from, lte: to } }, from, to }
  }
  const sesion = await prisma.cashDrawerSession.findFirst({
    where: { id: sesionId, venueId },
    select: { id: true, cashRegisterId: true, openedAt: true, closedAt: true, shiftId: true },
  })
  if (!sesion) throw new NotFoundError('Esa sesión de caja no existe en este negocio', 'SESION_NO_EXISTE')
  const prefijoReembolso = cashRefundDrawerLocalId('')
  // Codex v12 r1 #6: sólo los del corte; un reembolso que llegó después de firmar no entra a «Métodos de pago» de un corte sin foto.
  const movimientos = await prisma.cashDrawerEvent.findMany({
    where: {
      sessionId: sesion.id,
      ...DEL_CORTE,
      OR: [{ note: { startsWith: NOTA_ANTES_DE_ABRIR } }, { localId: { startsWith: prefijoReembolso } }],
    },
    select: { localId: true },
    take: MAX_ADOPTADOS_POR_SESION,
  })
  const adoptados = movimientos
    .map(m =>
      m.localId?.startsWith(prefijoReembolso) ? m.localId.slice(prefijoReembolso.length) || null : paymentIdDeLaVentaDelServidor(m.localId),
    )
    .filter((id): id is string => !!id)
  // v12.3 B3: el cobro cuyo movimiento quedó «llegó después» en esta sesión no sale arriba por la ventana: ya sale abajo, una sola vez.
  // ve-posteriores: búsqueda de los movimientos posteriores de esta sesión, para excluir su pago de la ventana
  const posteriores = await prisma.cashDrawerEvent.findMany({
    where: { sessionId: sesion.id, venueId, posteriorAlCierre: true },
    select: { localId: true },
    take: MAX_ADOPTADOS_POR_SESION,
  })
  const pagosPosteriores = posteriores
    .map(m =>
      m.localId?.startsWith(prefijoReembolso) ? m.localId.slice(prefijoReembolso.length) || null : paymentIdDeLaVentaDelServidor(m.localId),
    )
    .filter((id): id is string => !!id)
  const hasta = sesion.closedAt ?? new Date()
  const enSuVentana: Prisma.PaymentWhereInput = {
    cashRegisterId: sesion.cashRegisterId,
    sinCaja: false,
    createdAt: { gte: sesion.openedAt, lte: hasta },
    ...(pagosPosteriores.length ? { id: { notIn: pagosPosteriores } } : {}),
    // Un cobro sin red hecho ANTES de abrir que esta sesión no adoptó no es suyo (aunque llegara con ella abierta), como en el conciliador.
    OR: [{ horaDelCobro: null }, { horaDelCobro: { gte: sesion.openedAt } }],
    AND: [sinEfectivoDeOtroCorte(sesion)],
  }
  return {
    where: { ...base, ...(adoptados.length ? { OR: [enSuVentana, { id: { in: adoptados } }] } : enSuVentana) },
    from: sesion.openedAt,
    to: hasta,
  }
}

/** ponytail: tope de devoluciones a las que se les busca su cobro original; las de más se clasifican con sus columnas (r6 #9, raro). */
const MAX_DEVOLUCIONES_CON_ORIGINAL = 500

type RenglonDelDesglose = { method: string; total: number; tips: number }
const pesosDe = (v: number) => Number(v.toFixed(2))

/**
 * hz:80ad6cb1:D1: el corte en tres partes Y `tenderBreakdown` de UNA sola agrupación (Codex r6 #1: dos `groupBy` podían leer filas
 * distintas). Se agrupa en la base por las columnas que clasifican; las devoluciones se leen una a una (con tope) para tomar de su
 * cobro la evidencia en línea, si era de prueba y su nombre, como el Resumen de ventas. Mover una devolución de su grupo a su propia
 * fila no cambia la suma de su método.
 *
 * 🔴 Todo se lee en UNA foto de la base (REPEATABLE READ, Codex r7 #1 y #2): una devolución confirmada a media lectura no se mueve de
 * un grupo que no la contiene, y una caja que se firma a media lectura sale de su foto. Devuelve `null` (el corte sale como hoy) si la
 * caja ya se firmó en esa foto o si hay demasiados grupos.
 * Con tope de tiempo también en la base (Codex r8 #2 y r9 #2): 1 s para conseguir conexión y 2 s de lectura; si se pasa, el corte sale
 * como hoy y a esa consulta le quedan 12 de los 15 s que espera la app.
 */
async function desgloseConPorOrigen(venueId: string, where: Prisma.PaymentWhereInput, sesionId?: string) {
  return enUnaFoto(tx => desgloseEnUnaFoto(tx, venueId, where, sesionId), { timeoutMs: 2_000, maxWaitMs: 1_000 })
}

type LectorDelDesglose = Pick<Prisma.TransactionClient, 'cashDrawerSession' | 'payment' | 'venueTenderType'>

async function desgloseEnUnaFoto(tx: LectorDelDesglose, venueId: string, where: Prisma.PaymentWhereInput, sesionId?: string) {
  if (sesionId && (await tx.cashDrawerSession.findFirst({ where: { id: sesionId, venueId, status: 'CLOSED' }, select: { id: true } }))) {
    return null
  }
  const grupos = await tx.payment.groupBy({
    by: [
      'method',
      'type',
      'fundsFlow',
      'tenderTypeId',
      'tenderCountsAsCash',
      'merchantAccountId',
      'ecommerceMerchantId',
      'tenderLabel',
      'externalSource',
    ],
    where,
    _sum: { amount: true, tipAmount: true },
    orderBy: [{ method: 'asc' }, { tenderTypeId: 'asc' }],
    take: MAX_GRUPOS_DEL_CORTE + 1,
  })
  if (grupos.length > MAX_GRUPOS_DEL_CORTE) return null
  const porMetodo = new Map<string, RenglonDelDesglose>()
  for (const g of grupos) {
    const method = g.method || 'OTHER'
    const tips = Number(g._sum.tipAmount ?? 0)
    const r = porMetodo.get(method) ?? { method, total: 0, tips: 0 }
    r.total += Number(g._sum.amount ?? 0) + tips
    r.tips += tips
    porMetodo.set(method, r)
  }
  const tenderBreakdown = [...porMetodo.values()]
    .map(r => ({ method: r.method, total: pesosDe(r.total), tips: pesosDe(r.tips) }))
    .sort((a, b) => b.total - a.total)

  const tipoIds = [...new Set(grupos.map(g => g.tenderTypeId).filter((id): id is string => !!id))]
  const tipos = tipoIds.length
    ? await tx.venueTenderType.findMany({
        where: { venueId, id: { in: tipoIds } },
        select: { id: true, name: true },
        take: tipoIds.length,
      })
    : []
  const nombreDelTipo = new Map(tipos.map(t => [t.id, t.name]))
  const filas: FilaConDinero[] = grupos.map(g => ({
    method: g.method || 'OTHER',
    type: g.type ?? 'REGULAR',
    fundsFlow: g.fundsFlow,
    tenderTypeId: g.tenderTypeId,
    tenderCountsAsCash: g.tenderCountsAsCash,
    merchantAccountId: g.merchantAccountId,
    ecommerceMerchantId: g.ecommerceMerchantId,
    tenderLabel: g.tenderLabel,
    externalSource: g.externalSource,
    tenderTypeName: g.tenderTypeId ? (nombreDelTipo.get(g.tenderTypeId) ?? null) : null,
    original: null,
    monto: Number(g._sum.amount ?? 0),
    tips: Number(g._sum.tipAmount ?? 0),
  }))
  const conPorOrigen = (xs: FilaConDinero[]) => ({ tenderBreakdown, porOrigen: porOrigenDe(xs) })
  // Las devoluciones (no las de efectivo: siempre caen en «Efectivo») toman de su cobro lo que sus columnas no dicen.
  const devolucionesAgrupadas = filas.filter(f => f.type === 'REFUND' && f.method !== 'CASH')
  if (!devolucionesAgrupadas.length) return conPorOrigen(filas)
  const devoluciones = await tx.payment.findMany({
    where: { AND: [where, { type: 'REFUND', method: { in: [...new Set(devolucionesAgrupadas.map(f => f.method as PaymentMethod))] } }] },
    select: {
      method: true,
      fundsFlow: true,
      tenderTypeId: true,
      tenderCountsAsCash: true,
      merchantAccountId: true,
      ecommerceMerchantId: true,
      tenderLabel: true,
      externalSource: true,
      amount: true,
      tipAmount: true,
      processorData: true,
    },
    orderBy: { id: 'asc' },
    take: MAX_DEVOLUCIONES_CON_ORIGINAL,
  })
  const originalId = (d: (typeof devoluciones)[number]) => {
    const id = (d.processorData as { originalPaymentId?: unknown } | null)?.originalPaymentId
    return typeof id === 'string' ? id : null
  }
  const ids = [...new Set(devoluciones.map(originalId).filter((id): id is string => !!id))]
  const originales = ids.length
    ? await tx.payment.findMany({
        where: { venueId, id: { in: ids } },
        select: {
          id: true,
          method: true,
          type: true,
          fundsFlow: true,
          ecommerceMerchantId: true,
          tenderLabel: true,
          externalSource: true,
          tenderType: { select: { name: true } },
        },
        take: ids.length,
      })
    : []
  const porId = new Map(originales.map(o => [o.id, o]))
  // El grupo de una devolución: las MISMAS columnas que agrupó la base.
  const suGrupo = (d: (typeof devoluciones)[number]) =>
    devolucionesAgrupadas.find(
      f =>
        f.method === (d.method || 'OTHER') &&
        f.fundsFlow === d.fundsFlow &&
        f.tenderTypeId === d.tenderTypeId &&
        f.tenderCountsAsCash === d.tenderCountsAsCash &&
        f.merchantAccountId === d.merchantAccountId &&
        f.ecommerceMerchantId === d.ecommerceMerchantId &&
        f.tenderLabel === d.tenderLabel &&
        f.externalSource === d.externalSource,
    )
  const extra: FilaConDinero[] = []
  const tocados = new Set<FilaConDinero>()
  for (const d of devoluciones) {
    const o = porId.get(originalId(d) ?? '')
    const grupo = o && suGrupo(d)
    if (!o || !grupo) continue
    const monto = Number(d.amount)
    const tips = Number(d.tipAmount ?? 0)
    grupo.monto -= monto
    grupo.tips -= tips
    tocados.add(grupo)
    extra.push({
      ...grupo,
      original: {
        method: o.method,
        type: o.type,
        fundsFlow: o.fundsFlow,
        ecommerceMerchantId: o.ecommerceMerchantId,
        tenderLabel: o.tenderLabel,
        externalSource: o.externalSource,
        tenderTypeName: o.tenderType?.name ?? null,
      },
      monto,
      tips,
    })
  }
  // Un grupo que se vació porque todo su dinero pasó a filas con su original no deja un renglón en $0.00.
  const restantes = filas.filter(f => !(tocados.has(f) && Math.abs(f.monto) < 0.005 && Math.abs(f.tips) < 0.005))
  return conPorOrigen([...restantes, ...extra])
}

/** ¿La sucursal tiene prendido «Corte que cuadra con el banco»? Si la lectura falla, apagado: el corte sale como hoy (r6 #5). */
async function corteQueCuadraPrendido(venueId: string) {
  try {
    const ajustes = await prisma.venueSettings.findUnique({ where: { venueId }, select: { corteQueCuadraEnabled: true } })
    return ajustes?.corteQueCuadraEnabled === true
  } catch (error) {
    logger.warn('[corte que cuadra] no se pudo leer el ajuste; el corte sale como hoy', { venueId, error })
    return false
  }
}

interface DesgloseDelCorte {
  tenderBreakdown: RenglonDelDesglose[]
  totalTips: number
  from: string
  to: string
  /** Sólo un corte firmado con su foto. */
  desgloseAlFirmar?: FotoDelDesglose
  /** hz:80ad6cb1:D1: las tres partes, sólo para el POS. */
  porOrigen?: RenglonPorOrigen[]
  /** hz:80ad6cb1:D1: el switch está prendido aunque el corte salga por método (el conteo ciego sigue ocultando). */
  corteQueCuadra?: boolean
}

export async function getTenderBreakdown(venueId: string, from: Date, to: Date, sesionId?: string): Promise<DesgloseDelCorte> {
  // hz:80ad6cb1:D1: el corte en tres partes nunca va a una terminal (sus «Reportes» usan este mismo endpoint).
  const paraElPos = !getContext()?.terminalSerial
  // Con `sesionId` la ventana es la de la sesión (`from`/`to` del llamador no cuentan).
  if (!sesionId) {
    if (to.getTime() < from.getTime()) {
      throw new BadRequestError('`from` debe ser anterior a `to`')
    }
    if (to.getTime() - from.getTime() > TENDER_BREAKDOWN_MAX_DIAS * 24 * 60 * 60 * 1000) {
      throw new BadRequestError(`El desglose por método cubre como máximo ${TENDER_BREAKDOWN_MAX_DIAS} días por consulta`)
    }
  }
  // hz:de3ca3e4:D1 (plan v12 §6, B8): un corte firmado con su foto se lee de ella (no cambia aunque llegue algo después).
  const firmada = sesionId
    ? await prisma.cashDrawerSession.findFirst({
        where: { id: sesionId, venueId, status: 'CLOSED' },
        select: { desgloseAlFirmar: true, openedAt: true, closedAt: true },
      })
    : null
  if (firmada) {
    // hz:80ad6cb1:D1: la firma manda. Un corte firmado sale de su foto tal cual, con o sin `porOrigen`, prendido o apagado.
    const conPorOrigen = leerFotoConPorOrigen(firmada.desgloseAlFirmar)
    if (conPorOrigen) {
      const { porOrigen, ...foto } = conPorOrigen
      const tenderBreakdown = desgloseDeLaFoto(conPorOrigen)
      return {
        tenderBreakdown,
        totalTips: Number(tenderBreakdown.reduce((sum, t) => sum + t.tips, 0).toFixed(2)),
        from: firmada.openedAt.toISOString(),
        to: (firmada.closedAt ?? new Date(conPorOrigen.firmadoEn)).toISOString(),
        desgloseAlFirmar: foto,
        ...(paraElPos && porOrigen && { porOrigen }),
      }
    }
  }
  const alcance = await alcanceDelDesglose(venueId, from, to, sesionId)
  const ventana = { from: alcance.from.toISOString(), to: alcance.to.toISOString() }

  // hz:80ad6cb1:D1: sólo un corte VIVO lleva `porOrigen`, y sólo con el switch prendido AHORA. Uno firmado sin foto (cierre automático,
  // relevo, barrido) sale como hoy: no se reconstruye en tres partes lo que no se firmó así (Codex r4 #1).
  // Prendido y sin las tres partes (la base tardó o hay más de 200 grupos), el corte sale como hoy, pero la caja tiene que saber que
  // está prendido para no enseñar en el conteo ciego lo que esconden las tres partes (Codex r8 #1). Campo nuevo y opcional.
  let prendidoSinPartes = false
  if (paraElPos && !firmada && (await corteQueCuadraPrendido(venueId))) {
    prendidoSinPartes = true
    const conPorOrigen = await desgloseConPorOrigen(venueId, alcance.where, sesionId).catch(error => {
      logger.warn('[corte que cuadra] no se pudo leer el desglose en tres partes; el corte sale como hoy', { venueId, error })
      return null
    })
    if (conPorOrigen) {
      const { tenderBreakdown, porOrigen } = conPorOrigen
      const totalTips = Number(tenderBreakdown.reduce((sum, t) => sum + t.tips, 0).toFixed(2))
      return { tenderBreakdown, totalTips, ...ventana, porOrigen }
    }
    // Sin las tres partes, ¿fue porque la caja se firmó mientras se leía? Manda su foto (una vuelta: ya trae `firmada`). Sólo con el
    // switch prendido y sin tirar el corte si no se puede comprobar (Codex r9 #4): apagado no hay ni una lectura más que antes de D1.
    const seFirmo =
      !!sesionId && (await prisma.cashDrawerSession.count({ where: { id: sesionId, venueId, status: 'CLOSED' } }).catch(() => 0)) > 0
    // Lo pedido es un corte parcial: si la foto quedó por método, la caja sigue ocultando en el conteo ciego (Codex r9 #1).
    if (seFirmo) return { ...(await getTenderBreakdown(venueId, from, to, sesionId)), corteQueCuadra: true }
  }

  // 🔴 Se agrega en SQL, no en memoria: antes era un `findMany` sin `take` que traía cada cobro
  // del rango para sumarlo en un `Map` — la misma clase de consulta que tumbó producción el
  // 1-sep-2026. `groupBy` devuelve una fila por método, cueste lo que cueste el rango.
  const grupos = await prisma.payment.groupBy({
    by: ['method'],
    where: alcance.where,
    _sum: { amount: true, tipAmount: true },
    _count: { _all: true },
  })

  // `total` sigue incluyendo la propina —es lo que entró por ese método y lo que
  // el cajón tiene físicamente— pero viaja aparte cuánto de eso fue propina.
  // Mezclarlas sin distinguirlas escondía dinero que NO es del negocio: la propina
  // se le entrega al mesero, así que un corte que la suma al efectivo hace que el
  // cajón "cuadre" con dinero que se va a repartir.
  //
  // Se emite TODO método con actividad, incluido el que quedó en cero porque su venta y su
  // reembolso se cancelan: antes se filtraba y el método desaparecía del corte como si no hubiera
  // pasado nada. `tips` es ADITIVO: los clientes viejos siguen leyendo `total` igual que antes.
  const tenderBreakdown = grupos
    .map(g => {
      const tips = Number(g._sum.tipAmount ?? 0)
      const total = Number(g._sum.amount ?? 0) + tips
      return {
        method: g.method || 'OTHER',
        total: Number(total.toFixed(2)),
        tips: Number(tips.toFixed(2)),
      }
    })
    .sort((a, b) => b.total - a.total)

  const totalTips = Number(tenderBreakdown.reduce((sum, t) => sum + t.tips, 0).toFixed(2))

  return { tenderBreakdown, totalTips, ...ventana, ...(prendidoSinPartes && { corteQueCuadra: true }) }
}

// ============================================================================
// SYNC (Offline-first bulk event sync)
// ============================================================================

interface SyncEvent {
  /**
   * `CASH_SALE` sigue en la unión porque las apps ya desplegadas lo mandan y el contrato
   * `/mobile` no rompe versiones viejas — pero el servidor lo DESCARTA (ver `syncEvents`):
   * la venta en efectivo ya crea su propio movimiento al cobrar.
   */
  type: 'PAY_IN' | 'PAY_OUT' | 'CASH_SALE'
  amount: number // dollars
  note?: string
  staffId: string
  staffName: string
  orderId?: string
  createdAt?: string // ISO date
  /**
   * Llave de idempotencia del POS: el id con el que la app guarda el evento en su base
   * local (Android `CashDrawerEventEntity.id`, un UUID estable). Opcional para no romper
   * apps viejas — sin ella el reintento no se puede deduplicar. Misma llave y mismas
   * reglas de validación que en `pay-in` / `pay-out` (ver `normalizeLocalId`).
   */
  localId?: string | null
  /**
   * Identidad durable de la caja local donde ocurrió el movimiento. Aditivo: las apps
   * viejas pueden omitirla, pero entonces la fecha debe resolver UNA sola ventana histórica.
   */
  sessionId?: string | null
}

/** Un día offline completo cabe holgadamente; más se rechaza en vez de cargar la DB sin techo. */
const CASH_DRAWER_SYNC_EVENT_LIMIT = 500
/** A full offline day should touch few drawers; cap fan-out before holding transaction locks. */
const CASH_DRAWER_SYNC_SESSION_LIMIT = 100
/** El barrido legacy trae uno extra para detectar truncamiento; jamás adivina al tocar el techo. */
const CASH_DRAWER_SYNC_LEGACY_SESSION_LIMIT = 100

/** Lo que un lote de `/sync` metió a una caja ya cerrada (marcado `posteriorAlCierre`): su bitácora «llegó después». */
interface SyncClosedDrawerAudit {
  sessionId: string
  insertedCount: number
  localIds: string[]
}

function rejectCashDrawerSync(venueId: string, reason: string, details: Record<string, unknown> = {}): never {
  logger.warn('💵 [CASH-DRAWER] CASH_DRAWER_SYNC_REJECTED', { venueId, reason, ...details })
  throw new BadRequestError(
    'No se pudo identificar con seguridad la caja histórica de todos los movimientos. Nada fue sincronizado.',
    'CASH_DRAWER_SYNC_UNSAFE_IDENTITY',
    { reason, ...details },
  )
}

/**
 * Bulk sync events from mobile (for offline-first support).
 * Creates multiple events in a single transaction.
 */
/**
 * `appVersion` (header `x-app-version`) sólo alimenta la MÉTRICA de compatibilidad: cuántos
 * `CASH_SALE` empujan todavía las apps viejas y desde qué versión. Es lo que permite retirar el
 * descarte de abajo por DATO (N días con `droppedCashSales = 0`) y no por "ya están todos
 * actualizados" — decisión del founder (27-ago): nada de gates manuales, nada de código muerto.
 */
export async function syncEvents(
  venueId: string,
  events: SyncEvent[],
  appVersion?: string | null,
  actorStaffId?: string | null,
  puedeRetirar: boolean = true,
  /** hz:de3ca3e4:D1 (P2): el `X-Device-ID` del POS autenticado que sube el lote; va en cada fila. Ausente = no se conoce. */
  aparato?: string,
) {
  if (!events || events.length === 0) {
    throw new BadRequestError('No hay eventos para sincronizar')
  }
  // 🔴 EL SERVIDOR ES DUEÑO DEL `CASH_SALE` — el cliente ya no lo puede empujar.
  //
  // Desde que el cobro en efectivo crea su propio movimiento de caja en el servidor
  // (`services/shared/cashDrawerPosting.ts`, enganchado en `payCashOrder`,
  // `recordOrderPayment` y `recordFastPayment`), aceptar además el `CASH_SALE` que las
  // apps YA DESPLEGADAS empujan a este endpoint contaría la MISMA venta dos veces: un
  // SOBRANTE inventado, el mismo defecto que veníamos a arreglar pero al revés.
  //
  // No se puede deduplicar contra el evento del servidor: la app manda un UUID local
  // propio, no el `paymentId`, y un cheque partido en dos cobros iguales haría
  // indistinguibles el duplicado y el legítimo. Se descartan y punto.
  //
  // No se pierde nada: TODA venta en efectivo de un POS pasa por uno de esos tres
  // servicios, así que el movimiento nace igual —y ahora también cuando la app estaba
  // sin red, porque el intent `PAY_CASH` del outbox llega por `payCashOrder`. El push
  // del cliente era fire-and-forget SIN cola de reintento: si la respuesta se perdía,
  // el movimiento no existía nunca.
  //
  // PAY_IN y PAY_OUT siguen siendo del cliente: no nacen de un cobro.
  const droppedCashSales = events.filter(event => event.type === 'CASH_SALE').length
  // 🔴 La llave se valida aquí también: `/sync` es la OTRA puerta por la que un cliente
  // escribe en la columna indexada. Validar sólo `pay-in`/`pay-out` dejaría el hueco
  // abierto por donde entra el lote. Se valida lo que de verdad vamos a insertar (los
  // `CASH_SALE` se descartan más abajo, así que su llave nunca toca el índice).
  // 🔴 LISTA BLANCA de tipos, no lista negra. Un POS sin internet sólo puede haber hecho
  // ingresos y retiros: abrir y cerrar la caja son operaciones del servidor, con su propia
  // ruta y su propio candado. Descartar sólo `CASH_SALE` dejaba pasar `OPEN` y `CLOSE`, que
  // son valores válidos del enum de Prisma — y un `OPEN` inyectado se convertía en el fondo
  // de caja del cierre, así que uno de $0 antedatado borraba el fondo real del arqueo firmado.
  const TIPOS_DEL_CLIENTE = new Set(['PAY_IN', 'PAY_OUT'])
  const droppedInvalidTypes = events.filter(e => e.type !== 'CASH_SALE' && !TIPOS_DEL_CLIENTE.has(e.type)).length
  if (droppedInvalidTypes > 0) {
    logger.warn('💵 [CASH-DRAWER] /sync descartó eventos de un tipo que el cliente no puede empujar', {
      venueId,
      droppedInvalidTypes,
      tipos: [...new Set(events.filter(e => !TIPOS_DEL_CLIENTE.has(e.type) && e.type !== 'CASH_SALE').map(e => e.type))],
    })
  }

  // 🔴 Misma regla con y sin red: `/pay-out` pide `cash-drawer:pay-out`, así que el PAY_OUT que llega por aquí también.
  // Sin permiso se descarta y se cuenta; el lote responde 200 (un 4xx haría reintentar para siempre).
  const rechazadosSinPermiso = puedeRetirar ? 0 : events.filter(e => e.type === 'PAY_OUT').length
  if (rechazadosSinPermiso > 0) {
    logger.warn('💵 [CASH-DRAWER] /sync descartó PAY_OUT: el autor no tiene permiso de retirar', {
      venueId,
      actorStaffId: actorStaffId ?? null,
      rechazadosSinPermiso,
    })
  }

  // 🔴 Todo movimiento manual trae un importe finito y > 0 (H1, auditoría final): un PAY_IN de -50 bajaba el esperado
  // de la caja y dejaba retirar sin permiso. Los inválidos no se crean, se cuentan y se loguea; 200, nunca 4xx.
  const importeValido = (e: SyncEvent) => Number.isFinite(Number(e.amount)) && Number(e.amount) > 0
  const rechazadosPorImporte = events.filter(e => TIPOS_DEL_CLIENTE.has(e.type) && !importeValido(e)).length
  if (rechazadosPorImporte > 0) {
    logger.warn('💵 [CASH-DRAWER] /sync descartó movimientos con importe inválido (no finito o ≤ 0)', {
      venueId,
      actorStaffId: actorStaffId ?? null,
      rechazadosPorImporte,
    })
  }

  const acceptedEvents = events
    .filter(event => TIPOS_DEL_CLIENTE.has(event.type) && importeValido(event) && (puedeRetirar || event.type !== 'PAY_OUT'))
    .map(event => ({ ...event, localId: normalizeLocalId(event.localId, 'events[].localId') }))

  if (droppedCashSales > 0) {
    logger.info('💵 [CASH-DRAWER] CASH_SALE del cliente ignorado — el servidor ya lo registra al cobrar', {
      venueId,
      droppedCashSales,
    })
  }

  if (acceptedEvents.length === 0) {
    // 200 con lote vacío, no error: el push del cliente es fire-and-forget y un 4xx
    // aquí lo haría reintentar para siempre algo que nunca vamos a aceptar.
    return { syncedCount: 0, events: [], rechazadosSinPermiso, rechazadosPorImporte }
  }
  if (events.length > CASH_DRAWER_SYNC_EVENT_LIMIT) {
    rejectCashDrawerSync(venueId, 'REQUEST_LIMIT_EXCEEDED', {
      receivedCount: events.length,
      limit: CASH_DRAWER_SYNC_EVENT_LIMIT,
    })
  }

  const requestNow = new Date()
  const parseDate = (raw?: string | Date | null): Date | null => {
    if (!raw) return null
    const parsed = new Date(raw)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  type SessionWindow = {
    id: string
    venueId: string
    status: string
    openedAt: Date
    closedAt: Date | null
  }
  type Accepted = SyncEvent & { localId: string | null }
  type Resolved = { event: Accepted; session: SessionWindow; createdAt: Date }

  const explicitIds: string[] = []
  const legacyDates: Date[] = []
  for (const event of acceptedEvents as Accepted[]) {
    if (event.sessionId !== undefined && event.sessionId !== null) {
      if (typeof event.sessionId !== 'string' || event.sessionId.trim().length === 0 || event.sessionId.length > 128) {
        rejectCashDrawerSync(venueId, 'INVALID_EXPLICIT_SESSION_ID', { localId: event.localId })
      }
      explicitIds.push(event.sessionId)
    } else {
      const createdAt = parseDate(event.createdAt)
      if (!createdAt) rejectCashDrawerSync(venueId, 'LEGACY_TIMESTAMP_REQUIRED', { localId: event.localId })
      legacyDates.push(createdAt)
    }
  }

  // Explicit identities are fetched in one tenant-scoped, request-bounded query.
  const uniqueExplicitIds = [...new Set(explicitIds)].sort()
  const explicitSessions = uniqueExplicitIds.length
    ? await prisma.cashDrawerSession.findMany({
        where: { venueId, id: { in: uniqueExplicitIds } },
        select: { id: true, venueId: true, status: true, openedAt: true, closedAt: true },
        take: uniqueExplicitIds.length,
      })
    : []
  const explicitById = new Map(explicitSessions.map(session => [session.id, session as SessionWindow]))
  const missingExplicit = uniqueExplicitIds.filter(id => !explicitById.has(id))
  if (missingExplicit.length > 0) {
    rejectCashDrawerSync(venueId, 'EXPLICIT_SESSION_NOT_FOUND', { sessionIds: missingExplicit })
  }

  // Old clients have no durable id. One bounded interval scan covers the whole batch; each
  // timestamp must belong to exactly one candidate or the complete request is rejected.
  let legacySessions: SessionWindow[] = []
  // Varias cajas (Task 5): sólo las gavetas de la caja del aparato (una app vieja: la principal); «Ninguna» no tiene.
  const cajaLegacy = legacyDates.length > 0 ? await cajaDeLaPeticion(prisma, venueId) : null
  if (legacyDates.length > 0 && cajaLegacy && cajaLegacy.tipo !== 'NINGUNA') {
    const minLegacy = new Date(Math.min(...legacyDates.map(date => date.getTime())))
    const maxLegacy = new Date(Math.max(...legacyDates.map(date => date.getTime())))
    const candidates = await prisma.cashDrawerSession.findMany({
      where: {
        venueId,
        cashRegisterId: cajaKey(cajaLegacy),
        openedAt: { lte: maxLegacy },
        OR: [{ closedAt: { gte: minLegacy } }, { status: 'OPEN', closedAt: null }],
      },
      select: { id: true, venueId: true, status: true, openedAt: true, closedAt: true },
      orderBy: { id: 'asc' },
      take: CASH_DRAWER_SYNC_LEGACY_SESSION_LIMIT + 1,
    })
    if (candidates.length > CASH_DRAWER_SYNC_LEGACY_SESSION_LIMIT) {
      rejectCashDrawerSync(venueId, 'LEGACY_CANDIDATE_LIMIT_REACHED', {
        limit: CASH_DRAWER_SYNC_LEGACY_SESSION_LIMIT,
        from: minLegacy.toISOString(),
        to: maxLegacy.toISOString(),
      })
    }
    legacySessions = candidates as SessionWindow[]
  }

  const resolved: Resolved[] = (acceptedEvents as Accepted[]).map(event => {
    let session: SessionWindow
    const explicit = event.sessionId !== undefined && event.sessionId !== null
    if (explicit) {
      session = explicitById.get(event.sessionId as string) as SessionWindow
    } else {
      const createdAt = parseDate(event.createdAt) as Date
      const matches = legacySessions.filter(candidate => {
        const opened = new Date(candidate.openedAt).getTime()
        const end = candidate.closedAt
          ? new Date(candidate.closedAt).getTime()
          : candidate.status === 'OPEN'
            ? requestNow.getTime()
            : Number.NEGATIVE_INFINITY
        return opened <= createdAt.getTime() && createdAt.getTime() <= end
      })
      if (matches.length !== 1) {
        rejectCashDrawerSync(venueId, matches.length === 0 ? 'LEGACY_SESSION_NOT_FOUND' : 'LEGACY_SESSION_AMBIGUOUS', {
          localId: event.localId,
          createdAt: createdAt.toISOString(),
          candidateCount: matches.length,
        })
      }
      session = matches[0]
    }

    // Explicit identity remains authoritative even with a bad device clock. Its date is clamped
    // only to that exact drawer's own lifetime, never to a newer open drawer.
    const rawCreatedAt = parseDate(event.createdAt) ?? requestNow
    const opened = new Date(session.openedAt).getTime()
    const end = session.closedAt ? new Date(session.closedAt).getTime() : requestNow.getTime()
    const createdAt = new Date(Math.min(Math.max(rawCreatedAt.getTime(), opened), end))
    return { event, session, createdAt }
  })

  // 🔴 El AUTOR se comprueba contra el venue. El POS es compartido y el movimiento pudo
  // hacerlo alguien distinto de quien sincroniza, así que el `staffId` del cuerpo se
  // respeta —pero sólo si esa persona de verdad trabaja aquí—. Un id ajeno o inventado cae
  // al del token: antes, cualquiera con `payments:create` podía colgarle un retiro a un
  // compañero, o a alguien de otro negocio.
  const idsDelCuerpo = [...new Set(acceptedEvents.map(e => e.staffId).filter(Boolean))] as string[]
  const memberships = idsDelCuerpo.length
    ? await prisma.staffVenue.findMany({
        where: { venueId, staffId: { in: idsDelCuerpo } },
        select: { staffId: true },
        take: idsDelCuerpo.length,
      })
    : []
  const validos = new Set<string>(memberships.map(row => row.staffId))
  const autorDe = (event: SyncEvent) =>
    event.staffId && validos.has(event.staffId)
      ? { staffId: event.staffId, staffName: event.staffName }
      : { staffId: (actorStaffId ?? event.staffId) as string, staffName: event.staffName }

  // 🔴 `createMany` + `skipDuplicates` en vez de un `create` por evento — SOLO
  // para los eventos que traen `localId`.
  //
  // Las apps mandan el lote fire-and-forget y sin cola de reintento: si la respuesta se
  // pierde, el MISMO lote vuelve. El `create` ciego insertaba las filas otra vez y el cajón
  // terminaba con efectivo inventado — que el arqueo daba por bueno. Con la llave
  // `localId` del POS y el índice `@@unique([venueId, localId])`, el reintento choca y
  // Postgres lo salta en vez de duplicar.
  const keyed = resolved.filter(({ event }) => Boolean(event.localId))
  const localIds = [...new Set(keyed.map(({ event }) => event.localId as string))]
  const incomingTargetByLocalId = new Map<string, string>()
  for (const item of keyed) {
    const localId = item.event.localId as string
    const previous = incomingTargetByLocalId.get(localId)
    if (previous && previous !== item.session.id) {
      rejectCashDrawerSync(venueId, 'LOCAL_ID_SESSION_CONFLICT', { localId, sessionIds: [previous, item.session.id].sort() })
    }
    incomingTargetByLocalId.set(localId, item.session.id)
  }
  const existingKeyed = localIds.length
    ? // ve-posteriores: búsqueda por llave del lote de /sync (duplicados)
      await prisma.cashDrawerEvent.findMany({
        where: { venueId, localId: { in: localIds } },
        select: { id: true, localId: true, sessionId: true },
        take: localIds.length,
      })
    : []
  for (const existing of existingKeyed) {
    if (existing.localId && incomingTargetByLocalId.get(existing.localId) !== existing.sessionId) {
      rejectCashDrawerSync(venueId, 'LOCAL_ID_SESSION_CONFLICT', {
        localId: existing.localId,
        existingSessionId: existing.sessionId,
        requestedSessionId: incomingTargetByLocalId.get(existing.localId),
      })
    }
  }

  const bySession = new Map<string, Resolved[]>()
  for (const item of resolved) {
    const group = bySession.get(item.session.id) ?? []
    group.push(item)
    bySession.set(item.session.id, group)
  }
  const orderedGroups = [...bySession.entries()].sort(([left], [right]) => left.localeCompare(right))
  if (orderedGroups.length > CASH_DRAWER_SYNC_SESSION_LIMIT) {
    rejectCashDrawerSync(venueId, 'TARGET_SESSION_LIMIT_EXCEEDED', {
      targetSessionCount: orderedGroups.length,
      limit: CASH_DRAWER_SYNC_SESSION_LIMIT,
    })
  }

  // hz:de3ca3e4:D1 (P2): las sesiones que, bajo el candado, ya están CERRADAS. Se llena dentro de la transacción antes de insertar.
  const cerradas = new Set<string>()
  const toRow = (item: Resolved) => {
    const autor = autorDe(item.event)
    return {
      sessionId: item.session.id,
      venueId,
      type: item.event.type,
      amount: dollarsToDecimal(item.event.amount),
      note: item.event.note || null,
      staffId: autor.staffId,
      staffName: autor.staffName,
      orderId: item.event.orderId || null,
      localId: item.event.localId || null,
      createdAt: item.createdAt,
      ...(cerradas.has(item.session.id) ? { posteriorAlCierre: true } : {}),
      ...(aparato ? { createdByDeviceUid: aparato } : {}),
    }
  }

  // 🔴 Apps viejas sin `localId` (contrato /mobile: las versiones ya
  // distribuidas siguen funcionando): tras un `createMany` no hay llave para
  // RELEER sus filas, y responder `events: []` rompía a los clientes que
  // marcan su outbox local con el eco de la respuesta — re-mandaban el lote
  // completo en cada sync, y sin llave el índice único no puede deduplicarlo:
  // efectivo inventado causado por el propio cambio de forma. Se insertan una
  // a una (el comportamiento que esas apps siempre tuvieron) para poder
  // devolverlas.
  //
  // 🔴 TODO el lote va en UNA transacción (audit 2026-08-13): con inserts
  // sueltos, un fallo a media lista dejaba los primeros commiteados aunque el
  // request regresara error — el reintento del cliente los reinsertaba (los
  // sin llave no tienen dedupe) y el cajón inventaba efectivo. Todo-o-nada:
  // o entra el lote completo, o el reintento parte de cero.
  const { insertedCount, keyedRows, unkeyedRows, closedAudits } = await prisma.$transaction(
    async tx => {
      // Take every target row lock before the first insert. Stable id order prevents two devices
      // syncing overlapping historical drawers from deadlocking each other.
      for (const [sessionId] of orderedGroups) {
        const lock = await tx.cashDrawerSession.updateMany({
          where: { id: sessionId, venueId },
          data: { updatedAt: requestNow },
        })
        if (!lock || lock.count !== 1) {
          throw new BadRequestError(
            'Una caja cambió mientras se sincronizaba el lote. Nada fue sincronizado.',
            'CASH_DRAWER_SYNC_SESSION_CHANGED',
          )
        }
      }
      // hz:de3ca3e4:D1 (P2): la leída CERRADA sigue cerrada (no se reabre); la leída ABIERTA pudo cerrarse antes del candado y se relee
      // aquí, ya bajo él, con UNA consulta acotada. Si todas se leyeron cerradas, no hay consulta.
      const leidasAbiertas = orderedGroups.filter(([, items]) => items[0].session.status !== 'CLOSED').map(([id]) => id)
      for (const [id, items] of orderedGroups) if (items[0].session.status === 'CLOSED') cerradas.add(id)
      if (leidasAbiertas.length > 0) {
        const ahoraCerradas = await tx.cashDrawerSession.findMany({
          where: { venueId, id: { in: leidasAbiertas }, status: 'CLOSED' },
          select: { id: true },
          take: leidasAbiertas.length,
        })
        for (const { id } of ahoraCerradas) cerradas.add(id)
      }

      let durableKeyedRows = [] as Awaited<ReturnType<typeof prisma.cashDrawerEvent.findMany>>
      const createdUnkeyed = [] as Awaited<ReturnType<typeof prisma.cashDrawerEvent.create>>[]
      const audits: SyncClosedDrawerAudit[] = []
      const insertedKeyed =
        keyed.length > 0
          ? await tx.cashDrawerEvent.createManyAndReturn({
              data: keyed.map(toRow),
              skipDuplicates: true,
              select: { id: true, localId: true, sessionId: true },
            })
          : []
      for (const item of resolved.filter(({ event }) => !event.localId)) {
        createdUnkeyed.push(await tx.cashDrawerEvent.create({ data: toRow(item) }))
      }

      // createManyAndReturn identifies the exact keyed winners of the unique-key race. This
      // map therefore drives both reconciliation and audits; requested duplicates never appear.
      const insertedBySession = new Map<string, { count: number; localIds: string[] }>()
      for (const row of [...insertedKeyed, ...createdUnkeyed]) {
        const inserted = insertedBySession.get(row.sessionId) ?? { count: 0, localIds: [] }
        inserted.count += 1
        if (row.localId) inserted.localIds.push(row.localId)
        insertedBySession.set(row.sessionId, inserted)
      }
      const changedSessionIds = [...insertedBySession.keys()].sort()

      // hz:de3ca3e4:D1 (plan v11 C, C1): lo que entró a una caja ya cerrada (marcado arriba) no mueve su corte firmado; sólo deja
      // su bitácora «llegó después».
      for (const sessionId of changedSessionIds) {
        const insertedForSession = insertedBySession.get(sessionId)
        if (!insertedForSession || !cerradas.has(sessionId)) continue
        audits.push({ sessionId, insertedCount: insertedForSession.count, localIds: [...new Set(insertedForSession.localIds)].sort() })
      }

      // The preflight read cannot close the race by itself: two requests can both see no row,
      // target different drawers, and let the unique key choose one winner. Re-read under this
      // transaction after createMany while every requested drawer is still locked. The loser
      // aborts instead of echoing/acknowledging a row attached to a different drawer.
      if (localIds.length > 0) {
        // ve-posteriores: acuse de /sync: el eco por llave incluye lo marcado
        durableKeyedRows = await tx.cashDrawerEvent.findMany({
          where: { venueId, localId: { in: localIds } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: localIds.length,
        })
        for (const durable of durableKeyedRows) {
          if (durable.localId && incomingTargetByLocalId.get(durable.localId) !== durable.sessionId) {
            rejectCashDrawerSync(venueId, 'LOCAL_ID_SESSION_CONFLICT_AFTER_INSERT', {
              localId: durable.localId,
              existingSessionId: durable.sessionId,
              requestedSessionId: incomingTargetByLocalId.get(durable.localId),
            })
          }
        }
      }

      return {
        insertedCount: insertedKeyed.length + createdUnkeyed.length,
        keyedRows: durableKeyedRows,
        unkeyedRows: createdUnkeyed,
        closedAudits: audits,
      }
    },
    // Timeout explícito (audit max): el default de 5s de la tx interactiva no
    // aguanta el lote de una app vieja que reconecta tras un día offline
    // (~cientos de creates secuenciales sin llave). Un P2028 aquí revertía el
    // lote completo y el cliente lo reintentaba idéntico por siempre.
    { timeout: 30_000 },
  )

  // Audit attempts happen only after the transaction has committed. Duplicates (`inserted=0`)
  // intentionally do not create another mutation audit.
  if (insertedCount > 0) {
    await logAction({
      staffId: actorStaffId ?? acceptedEvents[0]?.staffId,
      venueId,
      action: 'CASH_DRAWER_SYNC',
      entity: 'CashDrawerSession',
      entityId: orderedGroups[0][0],
      data: {
        eventCount: insertedCount,
        receivedCount: events.length,
        droppedCashSales,
        appVersion: appVersion ?? null,
        source: 'MOBILE',
        sessionIds: orderedGroups.map(([sessionId]) => sessionId),
      },
    })
  }

  for (const audit of closedAudits) {
    await logAction({
      staffId: actorStaffId ?? acceptedEvents[0]?.staffId,
      venueId,
      action: 'CASH_DRAWER_EVENT_AFTER_CLOSE',
      entity: 'CashDrawerSession',
      entityId: audit.sessionId,
      data: { cause: 'OFFLINE_BATCH', source: 'MOBILE_SYNC', insertedCount: audit.insertedCount, localIds: audit.localIds },
    })
  }

  // `createMany` no devuelve filas: la transacción ya releyó por `localId` mientras
  // conservaba los candados de todas las cajas objetivo. Ese mismo resultado durable
  // es el eco que permite al cliente marcar todo su outbox sin una segunda lectura.
  const allRows = [...keyedRows, ...unkeyedRows].sort((a, b) => {
    const byDate = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    return byDate || a.id.localeCompare(b.id)
  })

  return {
    syncedCount: insertedCount,
    events: allRows.map(row => formatEvent(row)),
    rechazadosSinPermiso,
    rechazadosPorImporte,
  }
}

// ============================================================================
// HELPERS
// ============================================================================

async function getOpenSession(venueId: string) {
  // Varias cajas (Task 5): la gaveta de la caja del aparato; «Ninguna» no tiene (el mismo 404).
  const session = await prisma.cashDrawerSession.findFirst({
    where: sesionAbiertaWhere(venueId, await cajaDeLaPeticion(prisma, venueId)),
  })

  if (!session) {
    throw new NotFoundError('No hay una caja abierta. Abre una caja primero.')
  }

  return session
}

/**
 * Efectivo que DEBERÍA haber en el cajón: inicial + PAY_IN + CASH_SALE − PAY_OUT.
 *
 * Los tres tipos que suman/restan tienen dueño y ninguno se cuenta dos veces:
 *   · `CASH_SALE` — lo crea el SERVIDOR al cobrar (`services/shared/cashDrawerPosting.ts`,
 *     enganchado en `payCashOrder`, `recordOrderPayment` y `recordFastPayment`), con una
 *     llave derivada del `paymentId`. Reproducir el mismo pago del outbox no duplica nada,
 *     y `syncEvents` descarta los `CASH_SALE` que empujan las apps para no sumar dos veces.
 *     Incluye la propina en efectivo, igual que `cashCloseout.dashboard.service.ts`.
 *   · `PAY_OUT` — retiros a mano Y el reembolso en efectivo (`refund.mobile.service.ts`),
 *     que es el ÚNICO que mueve el cajón por un reembolso: el Payment negativo del refund
 *     no vuelve a entrar por el enganche de ventas.
 *   · `PAY_IN` — entradas a mano; siguen siendo del cliente.
 */
/**
 * Exportada para que el dashboard (`cashDrawer.dashboard.service`) muestre EXACTAMENTE el
 * mismo esperado que vio el cajero al cerrar. Dos fórmulas = dos verdades para el mismo
 * dinero, que es justo lo que la unificación de caja está quitando.
 */
export function calculateExpectedAmount(session: any): number {
  let expected = Number(session.startingAmount)

  for (const event of session.events) {
    const amount = Number(event.amount)
    switch (event.type) {
      case 'PAY_IN':
      case 'CASH_SALE':
        expected += amount
        break
      case 'PAY_OUT':
        expected -= amount
        break
    }
  }

  return Math.round(expected * 100) / 100
}

function dollarsToDecimal(dollars: number): Decimal {
  return new Decimal(Number(dollars).toFixed(2))
}

/**
 * @param incluirEsperado ¿el llamante tiene `cash-drawer:view-expected`? Con `false` (el
 * default) NO se sirve `expectedAmount` mientras la caja está ABIERTA — el conteo ciego
 * dejaría de serlo si el número viaja en la respuesta que el propio cajero puede pedir.
 *
 * 🔴 `startingAmount` y `events` SÍ se siguen mandando siempre: el POS los necesita para
 * calcular su esperado EN EL APARATO, que es lo que le permite cerrar sin internet. Por eso
 * aquí el conteo ciego lo aplica el cliente (ya lo hace, tras `cash-drawer:view-expected`) y
 * el servidor sólo deja de servirlo hecho. Ningún cliente lee este campo hoy —Android e iOS
 * lo calculan— así que omitirlo no cambia nada en los aparatos ya instalados.
 *
 * Una sesión CERRADA lo revela siempre: ese es el resultado que el cajero debe ver al
 * confirmar su conteo, y por eso el cierre no necesita tratarse aparte.
 */
function formatSession(session: any, incluirEsperado = false, llaves?: Map<string, DatosDelCobro>, tardios?: LoQueLlegoDespues) {
  const expectedAmount = calculateExpectedAmount(session)
  const revelar = incluirEsperado || session.status !== 'OPEN'

  return {
    id: session.id,
    venueId: session.venueId,
    // Varias cajas (Task 13, aditivo): de qué caja es la sesión (`null` = «Caja principal»). Sin él, una sesión de otra caja que
    // llega sólo por `/history` se guardaba en la tablet como de la principal.
    cashRegisterId: session.cashRegisterId ?? null,
    deviceName: session.deviceName,
    status: session.status,
    openedByStaffId: session.openedByStaffId,
    openedByName: session.openedByName,
    openedAt: session.openedAt.toISOString(),
    startingAmount: toDollars(session.startingAmount),
    closedByStaffId: session.closedByStaffId,
    closedByName: session.closedByName,
    closedAt: session.closedAt ? session.closedAt.toISOString() : null,
    actualAmount: session.actualAmount ? toDollars(session.actualAmount) : null,
    ...(revelar ? { expectedAmount: Number(expectedAmount.toFixed(2)) } : {}),
    overShort: session.overShort ? toDollars(session.overShort) : null,
    closingNote: session.closingNote,
    events: session.events ? session.events.map((event: any) => formatEvent(event, llaves)) : [],
    // Redondeo de efectivo de ESTA sesión (centavos con signo, aditivo): la suma de sus eventos, nunca por negocio y hora (una venta
    // tardía apartada de otra caja no entra). No esconde nada del conteo ciego: los eventos, que ya viajan, lo traen uno por uno.
    cashRoundingCents: (session.events ?? []).reduce(
      (acc: number, event: any) => acc + Math.round(Number(event.cashRoundingAmount ?? 0) * 100),
      0,
    ),
    // hz:de3ca3e4:D1 (plan v11 C, aditivo, sólo CERRADA): lo que entró después de firmar. No está en `events` ni en `expectedAmount`
    // (el corte firmado no se mueve): `llegoDespues`, `totalLlegoDespues` y `diferenciaConLoQueLlego` (= overShort − total; null sin conteo).
    ...(session.status === 'CLOSED' && tardios ? tardios : {}),
  }
}

/**
 * 🔴 `localId` SALE EN LA RESPUESTA: sin él los clientes fusionan por INFERENCIA.
 *
 * La llave ya se guardaba —la manda el POS al sincronizar y el servidor la deriva del
 * `paymentId` para lo que escribe él (`srv-cash-sale:` / `srv-refund:`, ver
 * `services/shared/cashDrawerPosting.ts`)— pero NUNCA se devolvía. El cliente recibía el
 * evento del servidor sin forma de reconocer que ERA EL SUYO, así que lo insertaba al lado
 * del que ya tenía en su base local: el MISMO movimiento, dos filas, dos veces en el arqueo.
 *
 * Medido en Android: un PAY_IN de $100 que ya estaba en Room antes de actualizar la app deja
 * el esperado del cajero en **$5,330.00 en vez de $5,230.00 — +$100**, el tamaño exacto del
 * movimiento heredado (con un PAY_OUT el error va al otro lado: faltante inventado). No se
 * cura solo: la limpieza por tipo del cliente excluye PAY_IN/PAY_OUT a propósito (un retiro
 * sin red debe sobrevivir) y su promoción sólo corre al ESCRIBIR el evento, así que jamás
 * alcanza filas que ya estaban en la base. Es PERMANENTE.
 *
 * Con la llave la fusión es exacta: `localId` que el cliente reconoce → es suyo, la fila local
 * adopta el id del servidor (UNA fila); `localId` desconocido o null → es de otro aparato o lo
 * escribió el servidor, entra por su id.
 *
 * ADITIVO y OPCIONAL (contrato /mobile — nunca se quita ni se renombra un campo): `null`
 * cuando la fila no tiene llave, y una app vieja que no lo lee se comporta idéntico a hoy.
 *
 * 🔴 D23: `paymentIdempotencyKey` es la llave con la que el aparato mandó el cobro de una venta que escribió el SERVIDOR (ver
 * [llavesDeLosCobros]). Igual de aditivo, y SÓLO viene cuando se leyó el pago de esa venta: con su llave, o `null` si el pago no
 * tiene. En todo lo demás el campo NO VIENE, y eso quiere decir «no lo sé» (no es una venta del servidor, la lectura falló, el pago ya
 * no está en esta sucursal, o es un eco de `/sync`, `pay-in` o `pay-out`). El POS sólo descarta una copia suya por identidad cuando el
 * campo viene; sin él adivina como antes. Un `null` inventado le haría creer que la venta no es de ninguna de sus copias.
 *
 * hz:ddb06eb6:D2: `horaDelCobro` viene junto con esa llave: a qué hora se cobró la venta, o `null` si no se sabe (app vieja, panel, reloj
 * del aparato descartado: ver `cajaDelCobro.horaDelCobro`). Es sólo para enseñarla: `createdAt` sigue siendo la LLEGADA, que es la que
 * leen las reglas de dinero (founder, 16-nov: docs/decisiones-de-producto/precedentes.md, «Hora de un cobro hecho sin internet»).
 */
export function formatEvent(event: any, llaves?: Map<string, DatosDelCobro>) {
  return {
    id: event.id,
    sessionId: event.sessionId,
    type: event.type,
    amount: toDollars(event.amount),
    // Redondeo de efectivo (aditivo): la parte del CASH_SALE que no es venta ni propina. El POS lo conserva al adoptar la copia del
    // SERVIDOR, y su corte enseña la venta exacta y el redondeo aparte. 0 en todo lo demás y en los eventos de antes.
    cashRoundingAmount: toDollars(event.cashRoundingAmount ?? 0),
    note: event.note,
    staffId: event.staffId,
    staffName: event.staffName,
    orderId: event.orderId,
    localId: event.localId ?? null,
    ...(event.localId ? llaves?.get(event.localId) : undefined),
    createdAt: event.createdAt.toISOString(),
  }
}

/**
 * hz:054be7fb:D1: las 20 cajas de una página del historial juntaron 2,309 cobros en una sola lectura (query-guard, 30-dic-2026). Por
 * páginas, el servidor atiende a los demás entre una y otra. La respuesta es la misma, y si una página falla, falla entera.
 */
const PAGINA_DE_LLAVES = 1000

/** Lo que la venta que escribió el SERVIDOR toma de su pago. Se copia tal cual a la respuesta ([formatEvent]). */
type DatosDelCobro = { paymentIdempotencyKey: string | null; horaDelCobro: string | null }

/**
 * 🔴 D23 (`hz:e5ee98bc:D23`): `localId` de cada venta en efectivo que escribió el SERVIDOR → la llave con la que el aparato mandó
 * ese cobro (`Payment.idempotencyKey`).
 *
 * La venta del servidor se llama `srv-cash-sale:<paymentId>` y la copia que el POS escribe al cobrar se llama por la llave K de ese
 * cobro: sin un dato común, el POS adivinaba cuál era su copia, por orden y luego por importe. Una copia escrita tarde contaba dos
 * veces, y la venta de OTRO aparato del mismo importe se llevaba la copia de un cobro que seguía en la cola. K ya vive en el pago
 * (todo cobro del POS la manda: el `PAY_CASH` con el id del intent, la cola de cobros con el id de su fila y el cobro con red con su
 * llave), así que se resuelve al LEER: cubre a los 8 escritores de `postCashSaleToDrawer` y a las ventas de antes, sin migración.
 *
 * Devuelve sólo las ventas cuyo pago SE ENCONTRÓ (`localId` → su llave y su hora del cobro, `null` si el pago no la tiene). Una
 * lectura por página de [PAGINA_DE_LLAVES], acotada a la sucursal y con tope. Un pago que ya no está en esta sucursal (Codex r2: un job de un cliente a la medida mueve la orden y sus
 * pagos a otra y deja la caja) no se encontró: su venta sale SIN el campo («no lo sé»), nunca con un `null` que diga «no es tuya».
 * 🔴 Si la lectura FALLA, LANZA (Codex POS r5 #3): el campo ausente en una venta del servidor le dice al POS «servidor viejo» y lo
 * empareja por importe, así que tragarse la falla le hacía tomar la venta de otra caja por su propio cobro y omitir $40 del cajón.
 * La respuesta de la caja falla entera (5xx) y el POS conserva lo suyo, como con cualquier lectura que falla. Sólo `closeSession`,
 * que lee DESPUÉS de guardar el cierre, la tolera (ver ahí).
 */
async function llavesDeLosCobros(
  venueId: string,
  events: Array<{ type: string; localId?: string | null }>,
  db: Pick<Prisma.TransactionClient, 'payment'> = prisma,
): Promise<Map<string, DatosDelCobro>> {
  const ventaDelPago = new Map<string, string>() // paymentId → localId
  for (const event of events) {
    const paymentId = event.type === 'CASH_SALE' ? paymentIdDeLaVentaDelServidor(event.localId) : null
    if (paymentId) ventaDelPago.set(paymentId, event.localId as string)
  }
  if (ventaDelPago.size === 0) return new Map()
  const llaves = new Map<string, DatosDelCobro>()
  const ids = [...ventaDelPago.keys()]
  for (let desde = 0; desde < ids.length; desde += PAGINA_DE_LLAVES) {
    const pagina = ids.slice(desde, desde + PAGINA_DE_LLAVES)
    const pagos = await db.payment.findMany({
      where: { venueId, id: { in: pagina } },
      select: { id: true, idempotencyKey: true, horaDelCobro: true },
      take: pagina.length,
    })
    for (const pago of pagos) {
      const localId = ventaDelPago.get(pago.id)
      if (localId) {
        llaves.set(localId, {
          paymentIdempotencyKey: pago.idempotencyKey ?? null,
          horaDelCobro: pago.horaDelCobro?.toISOString() ?? null,
        })
      }
    }
  }
  return llaves
}

function toDollars(val: any): number {
  return Number(Number(val).toFixed(2))
}
