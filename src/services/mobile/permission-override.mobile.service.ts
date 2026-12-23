/**
 * PIN de autorización de gerente (manager override).
 *
 * Cambia un PIN + un permiso por un TOKEN de un solo uso, 60 s de vida, atado a
 * ESE permiso y ESE venue. `checkPermission` lo consume desde el header
 * `X-Permission-Override` y deja pasar la acción una vez.
 *
 * 🔴 El PIN se compara en TEXTO PLANO. Es una decisión explícita del founder
 * (2026-08-15) y no se re-propone. Consecuencia honesta: quien tenga lectura de
 * la base puede usar el PIN de un gerente y la bitácora diría su nombre igual.
 * La auditoría sirve para reconstruir qué pasó, NO como prueba de quién autorizó.
 */

import { randomUUID } from 'crypto'
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ForbiddenError } from '@/errors/AppError'
import { evaluatePermissionList } from '@/lib/permissions'
import { SELECT_FILA_DE_ROL, filaConcedeSinQueQuitarConceda } from '@/lib/permisosDelRol'
import { llaveDelDescuentoDelCliente } from '@/services/shared/descuentoDelCliente.service'
import { ParaLaHuella, revisarPinDeLaHuella } from '@/services/mobile/dactilar/pinDeLaHuella'
import { cajaDeLaLlave } from '@/lib/llaveDelCierre'
import { cuentaDeCobrarAjena } from '@/lib/llavesDeCuenta'
import { esLlaveDeAbrirCuenta } from '@/lib/llavesDeMesa'

/** Vida del token. Suficiente para reintentar la request, corto para no dejar la terminal elevada. */
export const OVERRIDE_TTL_MS = 60_000

/**
 * Vida de una autorización ATADA a una operación (`operationKey`).
 *
 * 🔴 7 días porque el retiro de caja se encola SIN RED: el gerente teclea su PIN en el aparato, el retiro sale
 * del cajón y el POS puede tardar días en reconectar. La autorización tiene que seguir valiendo cuando el POST
 * por fin llegue. Sólo sirve para SU llave, así que el riesgo de dejarla viva es el de esa única operación.
 */
export const OVERRIDE_TTL_ATADO_MS = 7 * 24 * 60 * 60 * 1000

export class OverrideInvalidPinError extends Error {
  readonly code = 'OVERRIDE_INVALID_PIN' as const
  constructor() {
    super('Código incorrecto')
    this.name = 'OverrideInvalidPinError'
  }
}

/**
 * El venue no tiene activada la autorización por PIN.
 *
 * 🔴 Existe porque el switch tiene que valer en el SERVER, no sólo en el POS.
 * Antes sólo se consultaba para adornar el 403 con `overridable`, así que un
 * negocio con la función apagada seguía emitiendo y aceptando tokens para
 * cualquiera que mandara la petición a mano (curl, un APK viejo). "Apagado"
 * ahora significa apagado.
 */
export class OverrideDisabledError extends Error {
  readonly code = 'OVERRIDE_DISABLED' as const
  constructor() {
    super('Este negocio no tiene activada la autorización con código de encargado')
    this.name = 'OverrideDisabledError'
  }
}

/** Permisos 4d-3: el PIN de «Cerrar caja» es para una caja que ya no está abierta (otro aparato la cerró) o no es de esta sucursal. */
export class CajaNoAbiertaParaCerrarError extends Error {
  readonly code = 'CAJA_NO_ABIERTA' as const
  constructor() {
    super('Esa caja ya no está abierta. Vuelve a abrir Caja.')
    this.name = 'CajaNoAbiertaParaCerrarError'
  }
}

/**
 * Permisos 4d-3: no se pudo saber quién pide cerrar la caja; el cierre busca la autorización por esa persona.
 * Permisos 4e-5 (hz:1c2e2347:D7): lo mismo al abrir una cuenta o cobrar la de otro mesero, con su propio texto.
 */
export class CierreSinQuienLoPideError extends Error {
  readonly code = 'CIERRE_SIN_QUIEN_LO_PIDE' as const
  constructor(texto = 'No se pudo saber quién cierra la caja. Vuelve a entrar e inténtalo otra vez.') {
    super(texto)
    this.name = 'CierreSinQuienLoPideError'
  }
}

export class OverrideInsufficientError extends Error {
  readonly code = 'OVERRIDE_INSUFFICIENT' as const
  /**
   * Quién es el dueño del PIN que se tecleó. NO se serializa al cliente: sirve
   * para que el controlador lo deje escrito en `ActivityLog`. Un PIN válido sin
   * el permiso es la señal clásica de fraude interno (alguien probando códigos
   * ajenos) y el rate limiter sólo lo frena, no lo deja registrado.
   */
  constructor(readonly authorizer?: { staffVenueId: string; role: StaffRole }) {
    super('Ese código tampoco tiene este permiso')
    this.name = 'OverrideInsufficientError'
  }
}

/**
 * Resuelve el permiso efectivo por el MISMO camino que checkPermission:
 * permissionSet asignado > VenueRolePermission + rol. Divergir aquí produciría
 * un PIN que se acepta y luego la acción falla igual (o al revés).
 *
 * 🔴 El Json de `StaffVenue.permissions` NO participa: hoy `checkPermission`
 * tampoco lo mira, así que tomarlo en cuenta aceptaría PINs para acciones que
 * el middleware seguiría rechazando.
 *
 * 🔴 Lo que el negocio le QUITÓ al rol (`deniedPermissions`) también cuenta, igual
 * que en `checkPermission`. Sin eso (Codex, B3b código r1, P1 #2) un ADMIN al que
 * el dueño le retiró `cfdi:configure` recibía 403 sin PIN, pero tecleaba SU PROPIO
 * PIN, obtenía un token de ese permiso y pasaba el middleware presentándolo.
 */
async function staffVenueCan(params: {
  venueId: string
  role: StaffRole
  permissionSet: { permissions: unknown } | null
  requiredPermission: string
}): Promise<boolean> {
  const { venueId, role, permissionSet, requiredPermission } = params

  if (permissionSet) {
    return evaluatePermissionList(permissionSet.permissions as string[], requiredPermission)
  }

  const fila = await prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role } },
    select: SELECT_FILA_DE_ROL,
  })
  // 🔴 En una fila heredada, las DOS lecturas con AND (Codex, B3b código r2, N1): aplicar exclusiones re-resuelve
  // dependencias y podía HABILITAR un token que sin ellas se rechazaba. Ver `filaConcedeSinQueQuitarConceda`.
  return filaConcedeSinQueQuitarConceda(role, fila, requiredPermission)
}

/**
 * ¿El gerente cuyo PIN ya se gastó en esta petición (`authContext.overrideAuthorizedBy`) tiene también `permission`? Misma
 * evaluación que al crear un PIN: membresía activa de este negocio, de una persona activa, por su permissionSet o su rol.
 * Lanza si la base falla (quien llama decide; nunca «sí»).
 */
export async function gerenteDelPinPuede(venueId: string, staffVenueId: string, permission: string): Promise<boolean> {
  const gerente = await prisma.staffVenue.findFirst({
    where: { id: staffVenueId, venueId, active: true, staff: { active: true } },
    select: { role: true, permissionSetId: true, permissionSet: true },
  })
  if (!gerente) return false
  return staffVenueCan({
    venueId,
    role: gerente.role,
    permissionSet: gerente.permissionSetId ? (gerente.permissionSet as any) : null,
    requiredPermission: permission,
  })
}

export async function createPermissionOverride(params: {
  venueId: string
  pin: string
  permission: string
  requestedById?: string | null
  /** `pay-out:<localId>:<centavos>`: ata la autorización a UNA operación (vive 7 días, ver `OVERRIDE_TTL_ATADO_MS`). */
  operationKey?: string | null
  /** Huella en lugar del PIN (hz:45c542ef:D1): la caja reconoció el dedo del gerente y manda SU PIN guardado. Sólo vale como él y con su
   *  huella vigente; si no, `HUELLA_PIN_VIEJO` (422), nunca el 401 de «Código incorrecto». Sin ella (o `null`): lo de siempre. */
  huella?: ParaLaHuella | null
  now?: Date
}): Promise<{ token: string; expiresAt: Date; authorizedBy: { id: string; name: string } }> {
  const { venueId, pin, permission, requestedById = null, operationKey = null, huella = null } = params
  const now = params.now ?? new Date()

  // 🔴 La puerta va ANTES de mirar el PIN: si el negocio no activó la función,
  // ni siquiera se compara un código. Fail-closed — `isManagerPinOverrideEnabled`
  // ya devuelve false si la lectura truena.
  if (!(await isManagerPinOverrideEnabled(venueId))) {
    throw new OverrideDisabledError()
  }

  // Permisos 4d-3 (hz:a3cf9914:D28, «como Square»): la autorización de «Cerrar caja» vale al DARLA (el cierre ya no mira su vencimiento
  // ni el permiso de hoy del gerente). Por eso se revisa aquí que ESA caja sea de la sucursal y siga abierta, y que se sepa quién la pide.
  const cajaACerrar = cajaDeLaLlave(operationKey)
  if (cajaACerrar) {
    if (!requestedById) throw new CierreSinQuienLoPideError()
    const caja = await prisma.shift.findFirst({ where: { id: cajaACerrar, venueId }, select: { id: true, status: true } })
    if (caja?.status !== 'OPEN') throw new CajaNoAbiertaParaCerrarError()
  }
  // Permisos 4e-5 (hz:1c2e2347:D7): abrir una cuenta y cobrar la de otro mesero también valen al DARLAS, y sólo para quien las pidió.
  if (!requestedById && (esLlaveDeAbrirCuenta(operationKey) || cuentaDeCobrarAjena(operationKey))) {
    throw new CierreSinQuienLoPideError('No se pudo saber quién pide la autorización. Vuelve a entrar e inténtalo otra vez.')
  }

  const staffVenue = await prisma.staffVenue.findFirst({
    // 🔴 Las DOS banderas, igual que el reloj checador
    // (`time-entry.mobile.service.ts`, sus cinco búsquedas): `active` es la
    // membresía en ESTE venue, `staff.active` es la cuenta de la persona. Con
    // sólo la primera, a un gerente dado de baja se le impedía checar entrada
    // mientras su código seguía autorizando reembolsos.
    where: { venueId, pin, active: true, staff: { active: true }, ...(huella ? { id: huella.paraStaffVenueId } : {}) },
    select: {
      id: true,
      role: true,
      permissionSetId: true,
      permissionSet: true,
      staff: { select: { firstName: true, lastName: true } },
    },
  })

  // Huella en lugar del PIN: el MISMO rechazo para el PIN ajeno, el inexistente, la huella quitada y la revisión vieja. Va ANTES de
  // mirar el permiso: una huella que ya no vale no debe enseñar qué puede o no puede autorizar esa persona.
  if (huella) await revisarPinDeLaHuella({ venueId, ...huella, encontrado: staffVenue ? { staffVenueId: staffVenue.id } : null })

  if (!staffVenue) {
    logger.warn('Override rechazado: ningún empleado activo de este venue tiene ese PIN', { venueId, permission })
    throw new OverrideInvalidPinError()
  }

  const can = await staffVenueCan({
    venueId,
    role: staffVenue.role,
    permissionSet: staffVenue.permissionSetId ? (staffVenue.permissionSet as any) : null,
    requiredPermission: permission,
  })

  if (!can) {
    // Auto-autorizarse es imposible por construcción: si TU PIN tuviera el
    // permiso, nunca habría habido 403 y este endpoint no se habría llamado.
    logger.warn('Override rechazado: ese PIN tampoco tiene el permiso', {
      venueId,
      permission,
      authorizerRole: staffVenue.role,
    })
    throw new OverrideInsufficientError({ staffVenueId: staffVenue.id, role: staffVenue.role })
  }

  const token = randomUUID()
  const expiresAt = new Date(now.getTime() + (operationKey ? OVERRIDE_TTL_ATADO_MS : OVERRIDE_TTL_MS))

  await prisma.permissionOverride.create({
    data: {
      venueId,
      token,
      permission,
      authorizedById: staffVenue.id,
      requestedById,
      operationKey,
      expiresAt,
    },
  })

  return {
    token,
    expiresAt,
    authorizedBy: {
      id: staffVenue.id,
      name: `${staffVenue.staff.firstName} ${staffVenue.staff.lastName}`.trim(),
    },
  }
}

/**
 * Consumo del token.
 *
 * SIN llave (todas las rutas de siempre): ATÓMICO y de UN uso. El `updateMany` con `consumedAt: null` en el WHERE
 * garantiza un solo uso aunque dos requests lleguen a la vez: la base decide, y sólo una recibe count 1. Nunca
 * separes esto en un read + un write. Honra el interruptor del negocio y exige `operationKey: null`: una
 * autorización atada a un retiro no sirve en otra ruta.
 *
 * CON llave (`operationKey`, hoy sólo el retiro de caja): sirve para ESA llave y ese permiso, vigente (7 días), y es
 * REUTILIZABLE. Es seguro porque el `@@unique([venueId, localId])` de `CashDrawerEvent` garantiza un solo retiro por
 * llave: reintentar el mismo POST no puede sacar dinero dos veces. `consumedAt` se marca la primera vez, sólo como rastro.
 * NO mira el interruptor: el retiro se autorizó cuando estaba prendido, y apagarlo después no puede rechazar un retiro
 * que ya salió del cajón (el POS lo reintenta desde su cola).
 *
 * 🔴 NUNCA lanza: corre dentro del camino de un 403 y un fallo de base no puede
 * convertir un "no tienes permiso" en un 500. Sin token válido → null → 403.
 */
export async function consumePermissionOverride(params: {
  token: string
  venueId: string
  permission: string
  route: string
  operationKey?: string | null
  /** Sólo un token que pidió ESTA persona (`PermissionOverride.requestedById`, su StaffVenue). Hoy sólo el alta de tu propia huella
   *  (Codex windows-arreglos r2 #6): un token pedido desde la sesión de otra persona no sirve ahí. Sin él: lo de siempre. */
  requestedById?: string | null
  now?: Date
}): Promise<{ authorizedById: string } | null> {
  const { token, venueId, permission, route, operationKey = null } = params
  const deQuienLaPidio = params.requestedById ? { requestedById: params.requestedById } : {}
  const now = params.now ?? new Date()
  // A3 (cierre): sin query string, también si quien llama la mandara (un código de tarjeta viajaba en una).
  const consumedRoute = route.split('?')[0]

  try {
    if (operationKey) {
      const row = await prisma.permissionOverride.findFirst({
        where: { token, venueId, permission, operationKey, expiresAt: { gt: now }, ...deQuienLaPidio },
        select: { authorizedById: true },
      })
      if (!row) return null

      // Sólo la primera vez escribe (consumedAt: null en el where); las demás son un no-op.
      await prisma.permissionOverride.updateMany({
        where: { token, consumedAt: null },
        data: { consumedAt: now, consumedRoute },
      })
      return { authorizedById: row.authorizedById }
    }

    // 🔴 El switch también manda al CONSUMIR, no sólo al emitir: si el negocio
    // apagó la función, un token vivo emitido hace 40 s deja de servir. Va antes
    // del updateMany a propósito — apagar el switch no puede QUEMAR los tokens
    // de quien alcanzó a pedirlos, sólo dejarlos sin efecto.
    if (!(await isManagerPinOverrideEnabled(venueId))) {
      logger.warn('Token de override presentado en un venue con la función apagada', { venueId, permission, route })
      return null
    }

    const claimed = await prisma.permissionOverride.updateMany({
      where: { token, venueId, permission, consumedAt: null, operationKey: null, expiresAt: { gt: now }, ...deQuienLaPidio },
      data: { consumedAt: now, consumedRoute },
    })

    if (claimed.count !== 1) return null

    const row = await prisma.permissionOverride.findUnique({
      where: { token },
      select: { authorizedById: true },
    })

    return row ? { authorizedById: row.authorizedById } : null
  } catch (error) {
    logger.error('No se pudo consumir el token de override — se trata como no autorizado', { venueId, permission, error })
    return null
  }
}

/**
 * Descuento del cliente (fase 1): el gerente cuyo PIN autorizó el descuento de ESTE cliente (`descuento-cliente:<customerId>:
 * <discountId>`, `discounts:apply`, vigente y de este negocio), para guardarlo en `OrderDiscount.authorizedById`.
 *
 * 🔴 LEE sin gastar: la autorización está atada al cliente y su descuento, no a la venta (la cajera puede editar el carrito
 * después del PIN). Y NUNCA hace fallar la venta: el servidor no exige el permiso, así que una autorización que no sirve
 * (otro cliente, otro descuento, vencida, de otro negocio) o una base caída sólo dejan el autorizador en `null`, con aviso.
 */
export async function autorizadorDelDescuentoDelCliente(p: {
  venueId: string
  token: string | null | undefined
  customerId: string | null | undefined
  discountId: string
  ahora?: Date
}): Promise<string | null> {
  const token = p.token?.trim()
  if (!token) return null
  const contexto = { venueId: p.venueId, customerId: p.customerId ?? null, discountId: p.discountId }
  if (!p.customerId) {
    logger.warn('Autorización del descuento del cliente sin cliente en la venta: se guarda sin autorizador', contexto)
    return null
  }
  try {
    const fila = await prisma.permissionOverride.findFirst({
      where: {
        token,
        venueId: p.venueId,
        permission: 'discounts:apply',
        operationKey: llaveDelDescuentoDelCliente(p.customerId, p.discountId),
        expiresAt: { gt: p.ahora ?? new Date() },
      },
      select: { authorizedById: true },
    })
    if (!fila) logger.warn('Autorización del descuento del cliente que no sirve: se guarda sin autorizador', contexto)
    return fila?.authorizedById ?? null
  } catch (error) {
    logger.error('No se pudo leer la autorización del descuento del cliente: se guarda sin autorizador', { ...contexto, error })
    return null
  }
}

/**
 * Descuento del cliente (fase 2): como `autorizadorDelDescuentoDelCliente`, pero exige la llave CON tope
 * (`descuento-cliente:<customerId>:<discountId>:<topeCents>`) y devuelve el tope. La llave sin sufijo (fase 1) no acredita
 * ningún tope ⇒ `null`. LEE sin gastar. Lanza si la base falla (quien llama decide; no es la venta de la fase 1).
 */
export async function leerAutorizacionDelDescuentoConTope(
  venueId: string,
  token: string | undefined,
  customerId: string,
  discountId: string,
  ahora: Date = new Date(),
): Promise<{ autorizadoPor: string; topeCents: number } | null> {
  const t = token?.trim()
  if (!t) return null
  const base = `${llaveDelDescuentoDelCliente(customerId, discountId)}:`
  const fila = await prisma.permissionOverride.findFirst({
    where: {
      token: t,
      venueId,
      permission: 'discounts:apply',
      operationKey: { startsWith: base },
      expiresAt: { gt: ahora },
    },
    select: { authorizedById: true, operationKey: true },
  })
  const sufijo = fila?.operationKey?.slice(base.length)
  if (!fila || !sufijo || !/^\d{1,12}$/.test(sufijo)) return null
  return { autorizadoPor: fila.authorizedById, topeCents: Number(sufijo) }
}

/**
 * D6 (hz:1d10e3f9:D6, «como Square»): la llave del PIN que un gerente da al TOCAR un descuento de cuenta quien no tiene
 * `discounts:apply`: `descuento-cuenta:<id del descuento del catálogo | manual>`. Sin monto: el % se recalcula si la cuenta crece.
 */
export const llaveDelDescuentoDeCuenta = (etiqueta: string) => `descuento-cuenta:${etiqueta}`

/** D21: el valor que vio el gerente: `p` = diezmilésimas de % (hacia arriba), `m` = centavos. */
export type ValorDelPin = { tipo: 'p' | 'm'; n: number }

/**
 * D21 (hz:a3cf9914:D21): la llave del PIN de las cajas nuevas, atada al carrito y al valor:
 * `descuento-venta:<etiqueta>:<carrito>:<p… | m…>`. null si no es de esta forma.
 */
export function leerLlaveDeVenta(llave: string): { etiqueta: string; venta: string; valor: ValorDelPin } | null {
  const m = /^descuento-venta:([^:\s]+):([A-Za-z0-9-]{8,64}):(p|m)(\d{1,12})$/.exec(llave)
  return m ? { etiqueta: m[1], venta: m[2], valor: { tipo: m[3] as 'p' | 'm', n: Number(m[4]) } } : null
}

/**
 * 🔴 DINERO (D21). ¿El valor del PIN cubre el importe libre que mandó la caja? `m`: el importe no pasa del monto. `p`: no pasa del %
 * sobre el subtotal BRUTO que mandó la caja, con un centavo de holgura: la caja calcula el % sobre lo que queda tras los descuentos de
 * renglón (nunca más que el bruto), con su tope y al centavo, así que una venta honesta siempre cabe. Sin subtotal no se puede medir.
 */
export function cubreElImporte(valor: ValorDelPin, discountCents: number, subtotalCents: number | undefined): boolean {
  if (valor.tipo === 'm') return discountCents <= valor.n
  if (subtotalCents === undefined) return false
  return discountCents <= Math.ceil((subtotalCents * valor.n) / 1_000_000) + 1
}

/** D21: lo que la venta dice de sí misma para juzgar una llave atada: su carrito y si el valor de la llave cubre lo que escribe. */
/** `soloAtada` (4d, Codex código r1 #3): «Cobrar» de la TPV sólo acepta la llave atada; la de cuenta (sin venta ni importe) no le sirve. */
export type VentaDelPin = { venta: string | null; cuadra: (valor: ValorDelPin) => boolean; soloAtada?: true }

/** D6 · B: lo que pasó al querer gastar el PIN del cuerpo para ESTA venta. `yaUsado`: es de ESE descuento y vigente, pero ya no sirve. */
export type ReclamoDelPinDeCuenta =
  | { reclamado: true; autorizadoPor: string; pidio: string | null }
  /**
   * `gerenteNoActivo` (B v2 código r1): el gerente que lo autorizó ya no está activo en el negocio; el PIN no se gasta. `noCuadra`
   * (D21): es de ESE descuento pero de otro carrito o de otro valor; no se gasta.
   */
  | { reclamado: false; yaUsado: boolean; gerenteNoActivo?: true; noCuadra?: true }

/**
 * 🔴 DINERO (D6 · B, hz:1d10e3f9:D6, «el escritor es el único juez»). La venta gasta el PIN en SU transacción sólo si es de
 * `discounts:apply`, de este negocio, de ESE descuento (`etiqueta` = el que la venta APLICA, no el que dice el cuerpo), vigente y
 * libre: sirve a UNA venta (si la venta no nace, la reversión lo devuelve). No mira el interruptor del PIN (como toda llave atada:
 * se autorizó con él prendido). Devuelve quién lo autorizó y quién lo pidió, cada uno sólo si su membresía sigue existiendo (un
 * borrado definitivo no tumba la venta por la llave foránea, Codex r3 #8); si el gerente ya no está activo, `gerenteNoActivo`. El
 * reintento de la misma venta (misma llave) devuelve la que ya existe antes de llegar aquí. Límite aceptado (Codex r4 #3): el PIN
 * lo gana la primera venta que lo reclama.
 *
 * D21 (hz:a3cf9914:D21): la llave de las cajas nuevas (`descuento-venta:…`) además sólo sirve a SU carrito (`venta.venta`) y si su valor
 * cubre lo que la venta escribe (`venta.cuadra`); si no, `noCuadra` sin gastarla. La de las cajas de hoy (`descuento-cuenta:…`), como B v2.
 */
export async function reclamarPinDeCuentaEnTx(
  tx: Pick<Prisma.TransactionClient, 'permissionOverride' | 'staffVenue' | '$executeRaw'>,
  venueId: string,
  token: string,
  etiqueta: string,
  orderId: string,
  ahora: Date = new Date(),
  venta?: VentaDelPin,
  /** 4d: el cupón de «Cobrar» se autoriza con un PIN de «Canjear cupones»; lo demás, con uno de «Aplicar descuentos». */
  permiso: 'discounts:apply' | 'coupons:redeem' = 'discounts:apply',
): Promise<ReclamoDelPinDeCuenta> {
  const t = token.trim()
  const vigente = { token: t, venueId, permission: permiso, expiresAt: { gt: ahora } }
  const llave = (await tx.permissionOverride.findFirst({ where: vigente, select: { operationKey: true } }))?.operationKey
  if (!llave) return { reclamado: false, yaUsado: false }
  if (llave === llaveDelDescuentoDeCuenta(etiqueta)) {
    if (venta?.soloAtada) return { reclamado: false, yaUsado: false, noCuadra: true }
  } else {
    const atada = leerLlaveDeVenta(llave)
    // De OTRO descuento (o de otra operación): no es de éste, como si no lo trajera.
    if (atada?.etiqueta !== etiqueta) return { reclamado: false, yaUsado: false }
    if (!venta || atada.venta !== venta.venta || !venta.cuadra(atada.valor)) return { reclamado: false, yaUsado: false, noCuadra: true }
  }
  const reclamo = await tx.permissionOverride.updateMany({
    where: { ...vigente, operationKey: llave, consumedAt: null },
    data: { consumedAt: ahora, consumedRoute: `venta:${orderId}` },
  })
  // Es de ESE descuento y vigente (se acaba de leer): si no se pudo tomar, ya lo gastó otra venta.
  if (reclamo.count !== 1) return { reclamado: false, yaUsado: true }
  const fila = await tx.permissionOverride.findFirst({
    where: { token: t, venueId },
    select: { authorizedById: true, requestedById: true, expiresAt: true },
  })
  if (!fila) return { reclamado: false, yaUsado: true }
  const vivas = await membresiasVivasEnTx(tx, venueId, [fila.authorizedById, ...(fila.requestedById ? [fila.requestedById] : [])])
  // Codex B r1 #6 y B v2 código r1 #4: `ahora` se tomó ANTES de esperar los candados (el del UPDATE y el `FOR SHARE` del gerente);
  // si venció mientras tanto, no sirve. Se mira DESPUÉS del último candado.
  // Codex código r2 #3: lo que no autoriza no se gasta. En línea la reversión ya lo devolvía; de la cola la venta sí se guarda y el PIN
  // quedaba «usado» por una venta que entró sin autorización.
  const devolver = async (r: ReclamoDelPinDeCuenta) => {
    await tx.permissionOverride.updateMany({
      where: { token: t, venueId, consumedRoute: `venta:${orderId}` },
      data: { consumedAt: null, consumedRoute: null },
    })
    return r
  }
  if (!(fila.expiresAt > new Date())) return devolver({ reclamado: false, yaUsado: false })
  if (!vivas.has(fila.authorizedById)) return devolver({ reclamado: false, yaUsado: false, gerenteNoActivo: true })
  return {
    reclamado: true,
    autorizadoPor: fila.authorizedById,
    pidio: fila.requestedById && vivas.has(fila.requestedById) ? fila.requestedById : null,
  }
}

/**
 * D6 · B (Codex B r1 #5, B r2 #3): las membresías ACTIVAS de este negocio (persona activa), con su fila y la de la persona tomadas
 * (`FOR SHARE`) hasta que la venta confirme: un borrado definitivo o una desactivación a la vez esperan, en vez de tumbar la venta por
 * la llave foránea o dejar la firma de alguien que ya no está.
 */
export async function membresiasVivasEnTx(
  tx: Pick<Prisma.TransactionClient, 'staffVenue' | '$executeRaw'>,
  venueId: string,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  // Codex B v2 plan r1 #4: `FOR SHARE` (no `FOR KEY SHARE`): también espera a quien la desactiva a la vez (el tope de personal, «Quitar»,
  // la baja de la persona), no sólo al borrado; así lo que se lee activo sigue activo hasta que la venta confirme.
  await tx.$executeRaw`SELECT 1 FROM "StaffVenue" sv JOIN "Staff" s ON s.id = sv."staffId" WHERE sv.id IN (${Prisma.join(ids)}) FOR SHARE OF sv, s`
  // Codex B r2 #3: «Quitar» deja la membresía con `active: false`: un gerente quitado (o dado de baja) ya no autoriza, igual que al
  // emitir el PIN (`createPermissionOverride`, las dos banderas).
  const filas = await tx.staffVenue.findMany({
    where: { venueId, id: { in: ids }, active: true, staff: { active: true } },
    select: { id: true },
    take: ids.length,
  })
  return new Set(filas.map(m => m.id))
}

/**
 * Permisos 4d-2 (hz:a3cf9914:D28): el PIN de un pedido en línea de la TPV. `llave` = folio (o guardado) + acción
 * (`llavesDeAutorizacion.ts`); `permisos` = los de la ruta; `pidio` = el StaffVenue de la sesión; `requerido` = a la sesión le falta
 * alguno (con todos, el PIN no se lee ni se gasta: sólo sirve para reconocer un reenvío ya aplicado).
 */
export type AutorizacionAtada = {
  token: string
  llave: string
  permisos: string[]
  pidio: string
  requerido: boolean
  /** Los de `permisos` que le faltan a la sesión, de la MISMA lectura (Codex código r1 #1: «Ya llegó» dice si puede cobrar). */
  faltan?: string[]
  /** Permisos 4e-3 (hz:1c2e2347:D7): con el PIN ya aplicado, el gerente que autorizó (para la bitácora de lo que se enseña con él). */
  autorizadoPor?: string
}

type MotivoDelPin = 'NO_SIRVE' | 'GERENTE' | 'CIERRE' | 'CUENTA_CAMBIO'
const TEXTO_DEL_MOTIVO: Record<MotivoDelPin, string> = {
  CIERRE: 'La autorización no sirve para cerrar esta caja. Pide el PIN otra vez.',
  NO_SIRVE: 'La autorización ya no sirve para este pedido. Pide el PIN otra vez.',
  GERENTE: 'El gerente que autorizó ya no puede autorizar esto. Pide el PIN a otro.',
  // Permisos 4e-5 (hz:1c2e2347:D7): la cuenta ya no es la que vio el gerente (otra versión u otro importe).
  CUENTA_CAMBIO: 'La cuenta cambió mientras se autorizaba. Revísala y pide el PIN otra vez.',
}

/** Permisos 4e (hz:1c2e2347:D7): con `NO_SIRVE`, el prefijo de la llave dice de qué era el PIN; las demás llaves, «este pedido». */
const TEXTO_DE_LA_LLAVE: Partial<Record<string, string>> = {
  cuenta: 'La autorización ya no sirve para esta cuenta. Pide el PIN otra vez.',
  tarjetas: 'La autorización ya no sirve para esta venta de tarjetas de regalo. Pide el PIN otra vez.',
  merma: 'La autorización ya no sirve para esta merma. Pide el PIN otra vez.',
  mesa: 'La autorización ya no sirve para abrir esta cuenta. Pide el PIN otra vez.',
}

/** 403 propio: la TPV lo distingue del «tu puesto no puede» por su `code` y enseña su texto. */
export class AutorizacionNoSirveError extends ForbiddenError {
  constructor(motivo: MotivoDelPin, llave = '') {
    const deLaLlave = motivo === 'NO_SIRVE' ? TEXTO_DE_LA_LLAVE[llave.split(':')[0]] : undefined
    super(deLaLlave ?? TEXTO_DEL_MOTIVO[motivo], 'AUTORIZACION_NO_SIRVE')
  }
}

export type DbDelPin = Pick<
  Prisma.TransactionClient,
  'permissionOverride' | 'staffVenue' | 'venueSettings' | 'venueRolePermission' | '$executeRaw'
>

/**
 * ¿El gerente (membresía activa de una persona activa) tiene HOY todos `permisos`? UNA lectura de su puesto con la conexión que
 * recibe (Codex plan r1 #3: nunca un permiso leído antes de que el dueño cambiara el puesto y otro después), misma regla que
 * `staffVenueCan`.
 */
export async function gerentePuedeTodosEnTx(db: DbDelPin, venueId: string, staffVenueId: string, permisos: string[]): Promise<boolean> {
  const gerente = await db.staffVenue.findFirst({
    where: { id: staffVenueId, venueId, active: true, staff: { active: true } },
    select: { role: true, permissionSetId: true, permissionSet: true },
  })
  if (!gerente) return false
  if (gerente.permissionSetId && gerente.permissionSet) {
    const lista = (gerente.permissionSet as { permissions: unknown }).permissions as string[]
    return permisos.every(p => evaluatePermissionList(lista, p))
  }
  const fila = await db.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role: gerente.role } },
    select: SELECT_FILA_DE_ROL,
  })
  return permisos.every(p => filaConcedeSinQueQuitarConceda(gerente.role, fila, p))
}

export const filaDelPin = (db: DbDelPin, venueId: string, token: string) =>
  db.permissionOverride.findFirst({
    where: { token, venueId },
    select: {
      operationKey: true,
      permission: true,
      requestedById: true,
      authorizedById: true,
      expiresAt: true,
      consumedAt: true,
      consumedRoute: true,
    },
  })

const esDeEsta = (f: { operationKey: string | null; requestedById: string | null; permission: string }, a: AutorizacionAtada) =>
  f.operationKey === a.llave && f.requestedById === a.pidio && a.permisos.includes(f.permission)

const interruptorPrendido = async (db: DbDelPin, venueId: string) =>
  (await db.venueSettings.findUnique({ where: { venueId }, select: { managerPinOverrideEnabled: true } }))?.managerPinOverrideEnabled ===
  true

/**
 * 🔴 Gasta el PIN DENTRO de la transacción que cambia el pedido y devuelve quién autorizó. Lanza `AutorizacionNoSirveError` si no es de
 * su llave, de quien lo pidió, de un permiso de la ruta, vigente, libre, con el interruptor prendido (Codex plan r2 #6: un intento que
 * nunca se aplicó no sirve si el dueño lo apagó después) y con un gerente activo con TODOS los permisos de la ruta. Lanzar revierte la
 * transacción entera: el cambio, el gasto y la bitácora no quedan nunca separados.
 */
export async function exigirPinDeOperacionEnTx(tx: DbDelPin, venueId: string, a: AutorizacionAtada, ahora?: Date): Promise<string> {
  const f = await filaDelPin(tx, venueId, a.token)
  if (!f || !esDeEsta(f, a) || !(f.expiresAt > (ahora ?? new Date())) || !(await interruptorPrendido(tx, venueId))) {
    throw new AutorizacionNoSirveError('NO_SIRVE', a.llave)
  }
  const reclamo = await tx.permissionOverride.updateMany({
    where: { token: a.token, venueId, operationKey: a.llave, consumedAt: null },
    data: { consumedAt: ahora ?? new Date(), consumedRoute: a.llave },
  })
  if (reclamo.count !== 1) throw new AutorizacionNoSirveError('NO_SIRVE', a.llave)
  // Con la fila del gerente tomada (`FOR SHARE`) hasta que confirme: una baja a la vez espera.
  // Y la de quien lo pidió: una cajera quitada o dada de baja después de pedirlo ya no lo usa (Codex plan r3 nuevo #1).
  const vivas = await membresiasVivasEnTx(tx, venueId, [f.authorizedById, a.pidio])
  if (!vivas.has(a.pidio)) throw new AutorizacionNoSirveError('NO_SIRVE', a.llave)
  if (!vivas.has(f.authorizedById) || !(await gerentePuedeTodosEnTx(tx, venueId, f.authorizedById, a.permisos))) {
    throw new AutorizacionNoSirveError('GERENTE')
  }
  return f.authorizedById
}

/**
 * Sin gastar nada (Codex plan r2 #5): ¿la autorización sirve para contestar un camino que no escribe? Ya gastada en SU llave por quien la
 * pidió cuenta como aplicada (aunque después venza o se apague el interruptor: consultar un resultado confirmado sigue sirviendo).
 * Permisos 4e-4 (hz:1c2e2347:D7): con `vigente` lo que se lee es información de hoy, no ese resultado: la gastada pasa por las mismas
 * revisiones que la libre.
 */
export async function autorizacionValeParaLeer(
  db: DbDelPin,
  venueId: string,
  a: AutorizacionAtada,
  ahora: Date = new Date(),
  { vigente = false }: { vigente?: boolean } = {},
): Promise<{ vale: true; aplicada: boolean; autorizadoPor?: string } | { vale: false; motivo: MotivoDelPin }> {
  const f = await filaDelPin(db, venueId, a.token)
  if (!f || !esDeEsta(f, a)) return { vale: false, motivo: 'NO_SIRVE' }
  if (f.consumedAt && f.consumedRoute !== a.llave) return { vale: false, motivo: 'NO_SIRVE' }
  if (!f.consumedAt || vigente) {
    if (!(f.expiresAt > ahora) || !(await interruptorPrendido(db, venueId))) return { vale: false, motivo: 'NO_SIRVE' }
    if (!(await gerentePuedeTodosEnTx(db, venueId, f.authorizedById, a.permisos))) return { vale: false, motivo: 'GERENTE' }
  }
  return f.consumedAt ? { vale: true, aplicada: true, autorizadoPor: f.authorizedById } : { vale: true, aplicada: false }
}

/** ¿Este mismo PIN ya aplicó su llave? (el reenvío tras una respuesta perdida reconoce «se aplicó», como la llave de Stripe). */
export async function pinGastadoEnSuLlave(db: DbDelPin, venueId: string, a: AutorizacionAtada): Promise<boolean> {
  const f = await db.permissionOverride.findFirst({
    where: { token: a.token, venueId, operationKey: a.llave, requestedById: a.pidio, consumedRoute: a.llave, consumedAt: { not: null } },
    select: { token: true },
  })
  return f !== null
}

/**
 * ¿El venue activó el PIN de autorización? Nace OFF.
 * 🔴 NUNCA lanza: se llama en el camino de un 403 y un fallo de base no puede
 * convertir un "no tienes permiso" en un 500.
 */
export async function isManagerPinOverrideEnabled(venueId: string): Promise<boolean> {
  try {
    const settings = await prisma.venueSettings.findUnique({
      where: { venueId },
      select: { managerPinOverrideEnabled: true },
    })
    return settings?.managerPinOverrideEnabled === true
  } catch (error) {
    logger.error('No se pudo leer managerPinOverrideEnabled — se asume apagado', { venueId, error })
    return false
  }
}
