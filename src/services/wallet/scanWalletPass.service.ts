import { Prisma, StampRewardStatus, StampRewardType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { conPlazo } from '../../utils/conPlazo'
import { leerPrograma, topeDelDiaAlcanzado } from '../shared/loyaltyOnLateCustomer'
import { getStampCardStatus } from './stampLedger.service'
import { leerPartes } from './partesDelPremio'
import { premioEsComboSql } from './ventaConCombo'
import { descuentosDeLosClientes, type DescuentoDelCliente } from '../shared/descuentoDelCliente.service'
import { premiosApagadosSinPlan } from '@/services/loyalty/loGanado.service'

/**
 * Resuelve el QR de la tarjeta de un cliente, escaneado desde la terminal.
 *
 * 🔴 El código del QR lo puede leer CUALQUIERA que vea la pantalla del cliente — la
 * mesa de al lado, alguien en la fila, una foto. Por eso hay dos candados que no se
 * relajan: esto sólo lo llama personal autenticado del negocio, y sólo resuelve
 * tarjetas de ESE negocio. Sin el filtro por venue, el QR de un cliente de otra
 * sucursal identificaría a alguien que no es cliente de aquí.
 *
 * 🔴 Y devuelve el NOMBRE del cliente, nada más. El cajero necesita saber a quién le
 * está cobrando; su teléfono y su correo no hacen falta para eso, y la pantalla de una
 * terminal la ve cualquiera que esté en el mostrador.
 */

export interface ScanWalletPassResult {
  found: boolean
  /**
   * 🔴 El nombre puede venir VACÍO: un cliente creado desde un cobro rápido no
   * siempre lo tiene. Se devuelve tal cual, en vez de inventar un "Cliente" o dejar
   * que la terminal pinte "undefined undefined" delante de la persona.
   */
  customer?: { id: string; firstName: string | null; lastName: string | null }
  /**
   * hz:9520ac8a:D4 · B: lo de su ficha que la caja necesita al escanear, como al elegirla en «Clientes» (misma regla). `ficha` sólo
   * viaja si se pudo leer: `descuentoDelCliente: null` = ya no tiene (la caja lo quita); sin `ficha` (servidor viejo o la lectura
   * falló), la caja conserva lo que ya sabía de ESA clienta (Codex B r1 #6).
   * hz:2eb4740a:D14: `customerGroup`, su grupo (`null` = sin grupo, o eliminado); sin el campo, no se pudo leer.
   */
  ficha?: { descuentoDelCliente: DescuentoDelCliente | null; customerGroup?: { id: string; name: string } | null }
  stampsEarned?: number
  stampsRequired?: number
  rewardLabel?: string
  /**
   * Premios ya ganados y sin cobrar. Es lo que el cajero tiene que ver de inmediato.
   *
   * `rewardType` y `rewardValue` (aditivos) dejan que la caja muestre el descuento en la
   * cuenta ANTES de cobrar, como Square y Toast. Es un estimado: el monto que manda es el
   * que confirma el servidor al crear la venta (`stampReward.discountAmount`).
   */
  rewardsToClaim?: {
    id: string
    rewardLabel: string
    rewardType: StampRewardType
    rewardValue: number | null
    /**
     * Tarjeta de sellos fase 1 (aditivo, opcional): la PARTE que el premio congeló al nacer. La caja nueva estima con ella y, si la
     * cuenta no trae la pieza, dice «Agrega {nombre} para usar el premio». Un premio sin partes (o con unas ilegibles) no trae el campo.
     */
    parts?: ParteParaLaCaja[]
    /**
     * Codex código r1 · H5 (aditivo, opcional): el premio congeló una parte que no se puede leer. La caja nueva NO lo estima como «lo
     * más caro» (el canje lo rechaza con `STAMP_REWARD_PARTS_UNREADABLE`). Un premio genérico (sin partes) no trae el campo.
     */
    partsUnreadable?: true
    /**
     * S4 (hz:ca384958:D3, aditivo, opcional, sólo a la caja que manda `acceptsComboRewards`): la generación del premio (su `createdAt`,
     * ISO), que sólo cambia cuando se vuelve a ganar. La caja la devuelve como `stampRewardVersion` al canjear un combo.
     */
    version?: string
  }[]
  /**
   * Codex código r1 · H8 (aditivo, opcional): cuántos premios por cobrar tiene en TOTAL. `rewardsToClaim` trae hasta 20 (del más viejo
   * al más nuevo); si este número es mayor, la caja sabe que hay más.
   */
  pendingRewardsTotal?: number
  /**
   * Tarjeta de sellos fase 1 (aditivo): qué da sello. `null` = sin regla (toda venta con cliente suma). Con regla, la venta suma si
   * trae al menos un renglón de `productIds`, de una categoría de `categoryIds` o de `categoryProductIds` (la foto de los productos de
   * esas categorías al guardar; `null` = pasó de 500 y no se manda: la caja no decide por su cuenta, lo decide el SERVIDOR).
   */
  earnRule?: { productIds: string[]; categoryIds: string[]; categoryProductIds: string[] | null } | null
  /**
   * D50 (hz:b37dd7ea:D50, aditivo): si una venta de AHORA le suma sello, con la MISMA regla que `grantStamp` (plan con lealtad,
   * interruptor de sellos y tope del día del negocio). Es un pronóstico, no una reserva: dos ventas a la vez las ordena `grantStamp`.
   * Una app vieja lo ignora y sigue con su «esta compra le suma otro». `UNCHECKED` = no se pudo comprobar a tiempo: la app no
   * promete ni niega el sello (sólo enseña el avance).
   */
  stampThisSale?: { willStamp: boolean; reason?: 'DAILY_LIMIT_REACHED' | 'STAMPS_DISABLED' | 'UNCHECKED' }
}

/** Una parte del premio tal como la lee la caja. `productIds: null` = la foto de la categoría pasó de 500 productos y se omite (no es lo mismo que `[]`). */
export interface ParteParaLaCaja {
  tipo: 'PRODUCTO' | 'CATEGORIA'
  productId?: string
  categoryId?: string
  nombre: string
  productIds?: string[] | null
}

/** Una foto más grande que esto no viaja en el escaneo (hasta 20 premios × 5,000 ids serían MB por cada QR): la caja deja decidir al SERVIDOR. */
const MAX_FOTO_EN_EL_ESCANEO = 500
const foto = (ids: string[]): string[] | null => (ids.length > MAX_FOTO_EN_EL_ESCANEO ? null : ids)

/** `undefined` (el campo no viaja) si el premio no tiene partes o no se pueden leer: la caja estima como siempre. */
function partesParaLaCaja(valor: unknown): ParteParaLaCaja[] | undefined {
  return leerPartes(valor)?.map(p =>
    p.tipo === 'PRODUCTO'
      ? { tipo: p.tipo, productId: p.productId, nombre: p.nombre }
      : { tipo: p.tipo, categoryId: p.categoryId, nombre: p.nombre, productIds: foto(p.productIds) },
  )
}

/** El pronóstico no puede atrasar al cajero: si no contesta en este plazo, el escaneo sale con `UNCHECKED` (Codex D50 r1 #1). */
const PLAZO_DEL_PRONOSTICO_MS = 1000
const SIN_COMPROBAR = { willStamp: false, reason: 'UNCHECKED' } as const

async function pronosticoDelSello(venueId: string, customerId: string): Promise<NonNullable<ScanWalletPassResult['stampThisSale']>> {
  const programa = await leerPrograma(venueId)
  if (!programa.stampsEnabled) return { willStamp: false, reason: 'STAMPS_DISABLED' }
  if (await topeDelDiaAlcanzado(venueId, customerId, programa, new Date())) return { willStamp: false, reason: 'DAILY_LIMIT_REACHED' }
  return { willStamp: true }
}

/** Sin las dos listas (producto y categoría), no hay regla: toda venta con cliente suma, como siempre (igual que `ventaCalificaParaSello`). */
function reglaParaLaCaja(
  config: { stampEarnProductIds?: string[]; stampEarnCategoryIds?: string[]; stampEarnCategoryProductIds?: string[] } | null,
): ScanWalletPassResult['earnRule'] {
  const productIds = config?.stampEarnProductIds ?? []
  const categoryIds = config?.stampEarnCategoryIds ?? []
  if (productIds.length === 0 && categoryIds.length === 0) return null
  return { productIds, categoryIds, categoryProductIds: foto(config?.stampEarnCategoryProductIds ?? []) }
}

type PremioDelEscaneo = {
  id: string
  rewardLabel: string
  rewardType: StampRewardType
  rewardValue: Prisma.Decimal | number | null
  parts: unknown
  createdAt: Date
}

/**
 * S4: los premios por cobrar que la caja puede canjear. Una caja que no declara `acceptsComboRewards` (iOS, la TPV, ANDROID 2.25.70)
 * no ve los combos: se excluyen EN la consulta, antes del tope, y el total cuenta sólo los compatibles.
 */
async function premiosParaLaCaja(
  venueId: string,
  customerId: string,
  aceptaCombos: boolean,
): Promise<{ premios: PremioDelEscaneo[]; total: number | null }> {
  if (aceptaCombos) {
    const premios = await prisma.stampReward.findMany({
      where: { venueId, customerId, status: StampRewardStatus.PENDING },
      select: { id: true, rewardLabel: true, rewardType: true, rewardValue: true, parts: true, createdAt: true },
      // Del más viejo al más nuevo: la caja ofrece el primero que aplica a la cuenta. El total viaja en `pendingRewardsTotal` (H8).
      // Ronda 3 · R7: el mismo tope que la tienda (`leerOferta`, beneficios.service.ts). ponytail: tope de 100 por escaneo; pasado
      // 100, los más nuevos no viajan hasta cobrar los viejos. Para subirlo, paginar con un cursor (createdAt, id) en vez de crecer el take.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 100,
    })
    // `null`: el total de siempre, el que ya lee el avance de la cartilla (`getStampCardStatus`), sin consulta de más.
    return { premios, total: null }
  }
  // Un premio sin partes guarda `null` de JSON (o `NULL` de SQL si es de antes de la fase 1): el predicado lo deja pasar.
  const [premios, conteo] = await Promise.all([
    prisma.$queryRaw<PremioDelEscaneo[]>`
      SELECT sr.id, sr."rewardLabel", sr."rewardType", sr."rewardValue", sr.parts, sr."createdAt" FROM "StampReward" sr
      WHERE sr."venueId" = ${venueId} AND sr."customerId" = ${customerId} AND sr.status = 'PENDING' AND NOT (${premioEsComboSql('sr')})
      ORDER BY sr."createdAt" ASC, sr.id ASC
      LIMIT 100`,
    prisma.$queryRaw<Array<{ total: number }>>`
      SELECT COUNT(*)::int AS total FROM "StampReward" sr
      WHERE sr."venueId" = ${venueId} AND sr."customerId" = ${customerId} AND sr.status = 'PENDING' AND NOT (${premioEsComboSql('sr')})`,
  ])
  return { premios, total: Number(conteo[0]?.total ?? 0) }
}

/**
 * @param opciones.conFicha hz:9520ac8a:D4 · B (Codex B r3 #3): sólo quien puede ver clientes (`customers:read`) recibe la `ficha`, como
 * en «Clientes». Sin él, el escaneo es el de siempre (nombre, sellos y premios de sellos).
 */
export async function scanWalletPass(
  venueId: string,
  qrToken: string,
  opciones: { aceptaCombos?: boolean; conFicha?: boolean } = {},
): Promise<ScanWalletPassResult> {
  const pass = await prisma.walletPass.findFirst({
    where: { qrToken, venueId, active: true },
    select: { customerId: true },
  })
  // Un código de otro negocio, uno revocado o basura escaneada: todos igual. No se
  // distingue entre ellos ni en la respuesta ni en el mensaje.
  if (!pass) return { found: false }
  return tarjetaParaLaCaja(venueId, pass.customerId, opciones)
}

/**
 * hz:797e1cc9:D2: la tarjeta de una clienta que la caja ya conoce: la escaneada o la elegida por nombre en «Cobrar»
 * (`GET …/stamp-card/checkout`). La misma respuesta para las dos, para que la caja abra el mismo aviso.
 */
export async function tarjetaParaLaCaja(
  venueId: string,
  customerId: string,
  opciones: { aceptaCombos?: boolean; conFicha?: boolean } = {},
): Promise<ScanWalletPassResult> {
  const [customer, estado, { premios, total }, regla, stampThisSale, descuentos, customerGroup] = await Promise.all([
    prisma.customer.findFirst({
      // hz:575c6f3a:D1: el pase de una ficha eliminada ya no identifica a nadie en la caja.
      where: { id: customerId, venueId, active: true },
      // 🔴 Sólo el nombre. Ver la nota de privacidad arriba.
      select: { id: true, firstName: true, lastName: true },
    }),
    getStampCardStatus(venueId, customerId),
    // hz:39ee10e9:D2 (founder, 25-dic): sin plan y con los premios apagados por el dueño, la caja ya no los ofrece.
    premiosApagadosSinPlan(venueId).then(apagados =>
      apagados ? { premios: [], total: 0 } : premiosParaLaCaja(venueId, customerId, opciones.aceptaCombos === true),
    ),
    // La regla de «qué da sello» no depende del pronóstico (que tiene plazo): la caja la necesita aunque salga `UNCHECKED`.
    // Codex código r1 · H5: es una lectura secundaria: si falla o tarda, el escaneo identifica al cliente igual y `earnRule` no viaja.
    conPlazo(
      prisma.loyaltyConfig.findUnique({
        where: { venueId },
        select: { stampEarnProductIds: true, stampEarnCategoryIds: true, stampEarnCategoryProductIds: true },
      }),
      PLAZO_DEL_PRONOSTICO_MS,
    ).catch(() => undefined), // `undefined` = no se pudo comprobar (distinto de `null`: «sin regla, toda venta suma»)
    // Si el pronóstico falla o tarda, el escaneo sale igual, con `UNCHECKED` (la app ni promete ni niega): nunca lo tumba ni lo atrasa.
    conPlazo(pronosticoDelSello(venueId, customerId), PLAZO_DEL_PRONOSTICO_MS).catch(() => SIN_COMPROBAR),
    // D4 · B: lectura secundaria, como la regla: si falla o tarda, el escaneo identifica a la clienta igual y el campo no viaja.
    opciones.conFicha
      ? conPlazo(descuentosDeLosClientes(venueId, [customerId]), PLAZO_DEL_PRONOSTICO_MS).catch(() => undefined)
      : undefined,
    // hz:2eb4740a:D14: aparte, para que si falla o tarda no se lleve el descuento.
    opciones.conFicha
      ? conPlazo(
          prisma.customerGroup.findFirst({
            where: { venueId, active: true, customers: { some: { id: customerId } } },
            select: { id: true, name: true },
          }),
          PLAZO_DEL_PRONOSTICO_MS,
        ).catch(() => undefined)
      : undefined,
  ])

  if (!customer) return { found: false }

  return {
    found: true,
    // 🔴 Se reconstruye campo por campo en vez de devolver la fila tal cual. El
    // `select` de arriba ya acota lo que viaja desde la base, pero eso depende de que
    // nadie lo amplíe "para reusar la consulta" — y el día que alguien agregue el
    // teléfono ahí, se filtraría por aquí sin que nada avise. Dos candados: la
    // consulta y el mapeo.
    customer: { id: customer.id, firstName: customer.firstName, lastName: customer.lastName },
    ...(descuentos === undefined
      ? {}
      : {
          ficha: {
            descuentoDelCliente: descuentos.get(customer.id) ?? null,
            ...(customerGroup === undefined ? {} : { customerGroup }),
          },
        }),
    stampsEarned: estado.stampsEarned,
    stampsRequired: estado.stampsRequired,
    rewardLabel: estado.rewardLabel,
    // 🔴 Número, no Decimal: en JSON un Decimal sale como texto y la caja lo leería como cero.
    rewardsToClaim: premios.map(p => {
      const parts = partesParaLaCaja(p.parts)
      return {
        id: p.id,
        rewardLabel: p.rewardLabel,
        rewardType: p.rewardType,
        rewardValue: p.rewardValue == null ? null : Number(p.rewardValue),
        ...(parts ? { parts } : {}),
        ...(!parts && p.parts != null ? { partsUnreadable: true as const } : {}),
        ...(opciones.aceptaCombos ? { version: p.createdAt.toISOString() } : {}),
      }
    }),
    // S4: a una caja que no declara combos, sólo los compatibles.
    pendingRewardsTotal: total ?? estado.pendingRewards,
    ...(regla === undefined ? {} : { earnRule: reglaParaLaCaja(regla) }),
    stampThisSale,
  }
}
