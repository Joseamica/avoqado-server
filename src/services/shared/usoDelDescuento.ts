/**
 * 🔴 DINERO (hz:e82938e1:D19, encargos 01765a y 5b78aa): el ÚNICO dueño del uso que gastan las ventas del POS (Mesas y Mostrador de
 * ANDROID/WINDOWS, y la venta de la cola de la TPV que entra por `/mobile/orders`) en el tope de usos del catálogo
 * (`Discount.currentUses` / `maxTotalUses`, «primeros 100»). Antes Mesas revisaba el tope y nunca sumaba, y el Mostrador sumaba
 * DESPUÉS de guardar la venta, fuera de su transacción (una caída perdía el uso) y nunca contaba el descuento de cuenta que ANDROID manda
 * como importe con su etiqueta `descuentoDeCatalogoId`.
 *
 * La regla del founder (19-nov, «A», como Shopify y como el canje del cupón): **lo ya cobrado nunca se rechaza por el tope; se acepta,
 * la promoción queda un uso arriba y el dueño ve `DESCUENTO_SOBRE_TOPE` en la bitácora.** De ahí salen dos funciones:
 *
 * - `apartarUsoDeMesaEnTx` — Mesas pone el descuento en una cuenta abierta, ANTES de cobrar: ahí sí se puede decir «ya no hay» (en
 *   línea), contando los usos que un cupón apartó en una venta sin pagar. De la cola (la mesa ya lo dio sin red) nunca rechaza.
 * - `sumarUsosDeVentaEnTx` — la venta de Mostrador (ya cobrada o por cobrar en la misma petición): suma y avisa, nunca rechaza, en su
 *   PROPIA transacción corta después del commit de la venta (`terminarVentaDeMostrador`). La validación de antes de crear la venta
 *   (`validateDiscountActive`, como siempre) sigue diciendo «ya no hay» cuando el tope YA estaba lleno; lo que esto absorbe es el choque
 *   de dos cajas en el mismo segundo.
 *
 * 🔴 Candados (Codex r3 #3, #4, #5, #8 y r4 #4, #5, #6): ninguna de las dos toma el candado consultivo del cupón. Mesas toma la fila
 * `Discount` con la cuenta ya tomada (Order → Discount). La suma del Mostrador no vive dentro de la venta: su transacción sólo toma filas
 * `Discount`, en una pasada por id ascendente, así que no se cruza con el turno, el premio de sellos, la tarjeta de regalo ni la cuenta.
 *
 * Las filas de Mesas que sumaron quedan con `OrderDiscount.usoContado`; sólo ésas devuelven su uso (al quitarlas, al borrarse su cuenta
 * vacía o al convertirse en cortesía en un folio). El motor de la TPV y el canje del cupón cuentan por su lado.
 */
import { Prisma } from '@prisma/client'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import type { TxConReintento } from '@/utils/serializableRetry'
import { descuentoSinUsos } from './discount.service'
import { apartadosDeCupones, PARTE_QUE_CUENTA, SIN_CANJE_DE_LA_APLICACION } from './aplicacionDelDescuento'

/**
 * Los usos del tope del catálogo que los cupones de ESE descuento ya apartaron en ventas vivas sin canje. Lo suman a `currentUses` el
 * cupón (`apartarCupon`) y Mesas (abajo); el motor de automáticos usa `usosOcupadosDelTope`, que lee varios a la vez.
 */
export function usosApartadosPorCupones(db: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string, discountId: string) {
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Una aplicación separada en dos cuentas aparta UNO (sus partes que cuentan, sin canje de la aplicación).
  return apartadosDeCupones(db, venueId, { discountId })
}

/**
 * hz:6d7988af:D9: los usos ocupados del tope (`currentUses` + los apartados por cupones sin canje) de varios descuentos, en UNA consulta
 * que cuenta en la base. Una sola sentencia ve un solo instante (Codex D9 r2 #1): el canje pasa un uso de apartado a contador en una
 * transacción, así que se cuenta exactamente una vez, ni cero (daría el uso dos veces) ni dos (negaría una promoción con cupo). Y regresa
 * un número por descuento, sin importar cuántos códigos tenga (r1 #4 y r2 #2). Sin el candado del cupón, como Mesas (Codex r3 #4 de este
 * archivo): lo que se aparta en ese mismo instante lo absorbe la regla «A». Regresa también el tope de ESE instante (Codex r3 #2: si el
 * dueño lo cambia entre la lectura del catálogo y ésta, se compara contra el mismo momento).
 */
export async function usosOcupadosDelTope(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  ids: string[],
): Promise<Map<string, { ocupados: number; tope: number | null }>> {
  if (ids.length === 0) return new Map()
  const filas = await db.$queryRaw<Array<{ id: string; ocupados: number; tope: number | null }>>`
    SELECT d.id, (d."currentUses" + a.n)::int AS ocupados, d."maxTotalUses" AS tope
    FROM "Discount" d
    CROSS JOIN LATERAL (
      -- Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
      -- Una vez por aplicación: separar la cuenta no ocupa otro lugar del tope.
      SELECT count(DISTINCT COALESCE(od."aplicacionId", od.id))::int AS n
      FROM "CouponCode" cc
      JOIN "OrderDiscount" od ON od."couponCodeId" = cc.id
      JOIN "Order" o ON o.id = od."orderId"
      WHERE cc."discountId" = d.id AND o."venueId" = ${venueId} AND ${PARTE_QUE_CUENTA} AND ${SIN_CANJE_DE_LA_APLICACION}
    ) a
    WHERE d."venueId" = ${venueId} AND d.id = ANY(${ids}::text[])`
  return new Map((filas ?? []).map(f => [f.id, { ocupados: f.ocupados, tope: f.tope }]))
}

type FilaDelContador = { id: string; name: string; currentUses: number; maxTotalUses: number | null }
type Camino = 'mesa' | 'mostrador'

/** Las filas `Discount`, tomadas en UNA pasada por id ascendente (`FOR NO KEY UPDATE`, el modo del UPDATE del contador). */
export async function tomarFilas(tx: TxConReintento, venueId: string, ids: string[]): Promise<FilaDelContador[]> {
  if (ids.length === 0) return []
  const filas = await tx.$queryRaw<FilaDelContador[]>`
    SELECT id, name, "currentUses", "maxTotalUses" FROM "Discount"
    WHERE "venueId" = ${venueId} AND id = ANY(${ids}::text[])
    ORDER BY id
    FOR NO KEY UPDATE`
  const pedidos = new Set(ids)
  return (filas ?? []).filter(f => pedidos.has(f.id))
}

/**
 * El rastro para el dueño cuando un uso dejó el contador ARRIBA de su tope, en la transacción de quien sumó (si la venta se revierte, el
 * rastro también). Sin `staffId` en la fila (va en `data`): una referencia a una persona dada de baja no puede tumbar la venta.
 */
async function avisarSiPasoDelTopeEnTx(
  tx: TxConReintento,
  v: {
    venueId: string
    orderId: string
    discountId: string
    nombre: string
    usos: number
    tope: number | null
    camino: Camino
    sinRed: boolean
    quien?: string | null
  },
): Promise<boolean> {
  if (v.tope == null || v.usos <= v.tope) return false
  await writeLegacyActivityAuditTx(tx, {
    staffId: null,
    venueId: v.venueId,
    action: 'DESCUENTO_SOBRE_TOPE',
    entity: 'Order',
    entityId: v.orderId,
    data: {
      orderId: v.orderId,
      discountId: v.discountId,
      nombre: v.nombre,
      usos: v.usos,
      tope: v.tope,
      camino: v.camino,
      sinRed: v.sinRed,
      subidaPor: v.quien ?? null,
    },
  })
  return true
}

/**
 * Mesas: el descuento de cuenta entra a una cuenta abierta y gasta UN uso, en la transacción que ya tiene la cuenta.
 *
 * - En línea: rechaza con el texto de siempre si `currentUses + apartados del cupón >= tope`, leído con la fila `Discount` tomada (dos
 *   cajas con el último uso: la segunda espera la fila y lee el valor nuevo; el tope es el VIGENTE, no el que se leyó antes).
 * - De la cola sin red (`enLaCola`): la mesa ya lo dio; nunca rechaza, el uso cuenta y, si pasa del tope, deja `DESCUENTO_SOBRE_TOPE`.
 *
 * Los apartados se cuentan sin el candado consultivo del cupón (Codex r3 #4: ese candado contra la cuenta abría un ciclo con el
 * Mostrador con cupón y mesa). Si un cupón aparta el mismo último uso en ese instante, su canje al cobrar no rechaza (queda un uso
 * arriba, como decidió el founder; el canje todavía no deja el aviso: anotado como deuda).
 */
/**
 * D13 (Codex código-b r3 #1): toma la fila del descuento ANTES de leerla, para que tipo, valor y tope salgan de la misma versión aunque el
 * DUEÑO guarde un cambio en ese instante (su guardado espera, o ya terminó y se lee lo suyo). Es el candado del contador, en el mismo orden
 * (la cuenta ya está tomada; la fila `Discount` antes que los renglones): `apartarUsoDeMesaEnTx` lo vuelve a pedir sin esperar.
 */
export async function tomarDescuentoEnTx(tx: TxConReintento, venueId: string, discountId: string): Promise<void> {
  await tomarFilas(tx, venueId, [discountId])
}

export async function apartarUsoDeMesaEnTx(
  tx: TxConReintento,
  v: { venueId: string; orderId: string; discountId: string; enLaCola?: boolean; quien?: string | null },
): Promise<boolean> {
  const enLaCola = v.enLaCola === true
  const [d] = await tomarFilas(tx, v.venueId, [v.discountId])
  // El dueño lo borró del catálogo mientras tanto: no hay uso que contar (quien llama ya lo leyó y decide; D13: `false`).
  if (!d) return false
  if (!enLaCola && d.maxTotalUses != null) {
    const apartados = await usosApartadosPorCupones(tx, v.venueId, d.id)
    if (d.currentUses + apartados >= d.maxTotalUses) throw descuentoSinUsos(d.name)
  }
  await tx.discount.update({ where: { id: d.id }, data: { currentUses: { increment: 1 } } })
  await avisarSiPasoDelTopeEnTx(tx, {
    venueId: v.venueId,
    orderId: v.orderId,
    discountId: d.id,
    nombre: d.name,
    usos: d.currentUses + 1,
    tope: d.maxTotalUses,
    camino: 'mesa',
    sinRed: enLaCola,
    quien: v.quien,
  })
  return true
}

/**
 * La venta de Mostrador gasta UN uso de cada descuento de catálogo que lleva (uno por venta aunque se repita en varios renglones), y
 * NUNCA la rechaza (decisión «A»): si el contador queda arriba del tope, deja `DESCUENTO_SOBRE_TOPE` en la misma transacción. Corre
 * en su propia transacción después del commit de la venta. Un id que no es del negocio o que ya no existe no cuenta nada.
 */
export async function sumarUsosDeVentaEnTx(
  tx: TxConReintento,
  v: {
    venueId: string
    orderId: string
    discountIds: string[]
    enLaCola?: boolean
    quien?: string | null
  },
): Promise<string[]> {
  const ids = [...new Set(v.discountIds.filter(Boolean))].sort()
  const contados: string[] = []
  for (const d of await tomarFilas(tx, v.venueId, ids)) {
    contados.push(d.id)
    await tx.discount.update({ where: { id: d.id }, data: { currentUses: { increment: 1 } } })
    await avisarSiPasoDelTopeEnTx(tx, {
      venueId: v.venueId,
      orderId: v.orderId,
      discountId: d.id,
      nombre: d.name,
      usos: d.currentUses + 1,
      tope: d.maxTotalUses,
      camino: 'mostrador',
      sinRed: v.enLaCola === true,
      quien: v.quien,
    })
  }
  return contados
}

/**
 * hz:b0c28cec:D17: la fila del importe libre («Otro importe» con un descuento del catálogo) recibe el id de su etiqueta (y deja de ser
 * manual) SÓLO después de que la suma de su uso ya se confirmó, en su propia transacción corta: fila con id ⇒ uso contado («Quitar» en
 * la TPV resta por id; Codex r4 #1). Si esto falla o tarda (Codex r6 #1), el uso ya está sumado como en develop y la fila se queda con
 * su nombre y sin id. `SKIP LOCKED` (r5 #1): si otra caja tiene la fila tomada, no se espera. Las carreras con otra caja (r5 #2) son
 * riesgo aceptado por el founder (4-dic) hasta la fase 0 del contador de usos.
 */
export async function etiquetarFilaDelImporteLibreEnTx(
  tx: TxConReintento,
  f: { orderId: string; discountId: string; orderDiscountId: string },
): Promise<void> {
  const libre = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "OrderDiscount" WHERE id = ${f.orderDiscountId} AND "orderId" = ${f.orderId} AND "discountId" IS NULL
    FOR UPDATE SKIP LOCKED`
  if (!libre.length) return
  await tx.orderDiscount.updateMany({
    where: { id: f.orderDiscountId, orderId: f.orderId, discountId: null },
    data: { discountId: f.discountId, isManual: false },
  })
}

/** Devuelve UN uso (nunca baja de 0). Sólo para una fila con `usoContado`. */
export async function devolverUsoDelDescuentoEnTx(tx: TxConReintento, venueId: string, discountId: string): Promise<void> {
  await tx.discount.updateMany({
    where: { id: discountId, venueId, currentUses: { gt: 0 } },
    data: { currentUses: { decrement: 1 } },
  })
}

const PAGINA = 200

type ParteQueSale = { id: string; orderId: string; discountId: string | null; aplicacionId: string | null; usoContado: boolean }

/**
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * Una parte de una aplicación separada sale (se anula o se borra su cuenta, o se quita la fila). La aplicación sostiene UN uso mientras
 * alguna parte en OTRA cuenta viva todavía descuenta algo (`PARTE_QUE_CUENTA`):
 * - con una hermana que cuenta: la marca de la que sale pasa a ella (sólo se escribe `usoContado`, sin tocar llaves foráneas) y no se
 *   devuelve nada;
 * - sin ninguna: se devuelve el uso de la que sale (si lo sostenía) y el de una hermana que se quedó con la marca y ya no cuenta (bajó a
 *   $0): ésa pierde la marca aquí y queda con `usoDevueltoAlAnular`.
 *
 * 🔴 Quien llama YA tomó la fila `Discount` (`tomarFilas`): aquí se relee la marca y las hermanas DESPUÉS del candado, así que dos cuentas
 * de la misma aplicación que se anulan a la vez se forman una detrás de otra y la segunda ve lo que dejó la primera (R6-2).
 * `sostiene`: `marca` = el uso lo sostiene `usoContado` (Mesas); `siempre` = la fila lo sostiene por su camino (el motor de la TPV);
 * `soloPasar` = la fila se retira sin devolver nada (RETIRAR, como hoy): sólo pasa su marca. Devuelve cuántos usos bajar y si la fila
 * que sale devolvió el suyo.
 */
async function salidaDeLaParteEnTx(
  tx: TxConReintento,
  venueId: string,
  fila: ParteQueSale,
  sostiene: 'marca' | 'siempre' | 'soloPasar',
): Promise<{ usos: number; propia: boolean }> {
  const ninguno = { usos: 0, propia: false }
  if (!fila.discountId || !fila.aplicacionId) return ninguno
  // La fila puede ya no existir (el motor la borra antes): entonces vale lo que se leyó.
  const actual = await tx.orderDiscount.findFirst({ where: { id: fila.id }, select: { usoContado: true } })
  const marcada = actual ? actual.usoContado : fila.usoContado
  const hermanas = await tx.orderDiscount.findMany({
    where: { aplicacionId: fila.aplicacionId, orderId: { not: fila.orderId }, order: { venueId } },
    select: { id: true, usoContado: true, amount: true, order: { select: { status: true } } },
    orderBy: { id: 'asc' },
    take: PAGINA,
  })
  const cuentan = hermanas.filter(h => Number(h.amount) > 0 && h.order.status !== 'CANCELLED' && h.order.status !== 'DELETED')
  if (cuentan.length > 0) {
    const destino = cuentan.find(h => !h.usoContado)
    if (marcada && destino) {
      await tx.orderDiscount.update({ where: { id: destino.id }, data: { usoContado: true } })
      if (actual) await tx.orderDiscount.update({ where: { id: fila.id }, data: { usoContado: false } })
      return ninguno
    }
    // Todas las que cuentan ya sostienen una marca: la de la que sale sobra y se devuelve.
    return marcada && sostiene === 'marca' ? { usos: 1, propia: true } : ninguno
  }
  if (sostiene === 'soloPasar') return ninguno
  // Nadie más descuenta: la aplicación ya no sostiene nada. Las marcas que quedaron en hermanas que no cuentan regresan también.
  const huerfanas = hermanas.filter(h => h.usoContado).map(h => h.id)
  if (huerfanas.length > 0) {
    await tx.orderDiscount.updateMany({ where: { id: { in: huerfanas } }, data: { usoContado: false, usoDevueltoAlAnular: true } })
  }
  // Si una hermana se quedó con la marca, ESA marca era el uso de la aplicación y ya regresa arriba: la que sale por el motor
  // (`siempre`) no devuelve otro. Sin marcas en ninguna parte, el motor devuelve el suyo, como sin separar (revisión de Task 5).
  const propia = marcada || (sostiene === 'siempre' && huerfanas.length === 0)
  return { usos: huerfanas.length + (propia ? 1 : 0), propia }
}

/**
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 * Se QUITA una fila de su cuenta (Mesas: `sostiene` = `marca`; el motor de la TPV: `siempre`). Una fila que nunca se separó, como hoy:
 * devuelve un uso si lo sostenía. Una parte de una aplicación separada toma su `Discount` y decide con `salidaDeLaParteEnTx`.
 */
export async function devolverUsoDeLaFilaQueSeQuitaEnTx(
  tx: TxConReintento,
  venueId: string,
  fila: ParteQueSale,
  sostiene: 'marca' | 'siempre',
): Promise<void> {
  if (!fila.discountId) return
  if (!fila.aplicacionId) {
    if (sostiene === 'siempre' || fila.usoContado) await devolverUsoDelDescuentoEnTx(tx, venueId, fila.discountId)
    return
  }
  await tomarFilas(tx, venueId, [fila.discountId])
  const { usos } = await salidaDeLaParteEnTx(tx, venueId, fila, sostiene)
  for (let i = 0; i < usos; i++) await devolverUsoDelDescuentoEnTx(tx, venueId, fila.discountId)
}

/**
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 * RETIRAR (la fila se borra porque todos sus productos salen de la cuenta) no devuelve el uso, como hoy; pero si la fila sostenía la
 * marca de una aplicación que sigue descontando en otra cuenta, se la pasa. Quien llama ya tomó las filas `Discount`.
 */
export async function pasarLaMarcaDeLaParteEnTx(tx: TxConReintento, venueId: string, fila: ParteQueSale): Promise<void> {
  await salidaDeLaParteEnTx(tx, venueId, fila, 'soloPasar')
}

/**
 * Todas las filas de la cuenta con `usoContado` devuelven su uso en esta transacción (por páginas, sin tope que deje usos ocupados).
 * Las filas `Discount` se toman en una pasada ascendente y cada una baja lo suyo de una vez, sin bajar de 0. Con `soltarMarca` (la
 * anulación), las filas se quedan (historia de la cuenta anulada) sin `usoContado` y con `usoDevueltoAlAnular`, en la MISMA
 * transacción: un reintento de la anulación, el barrido de vacías, quitar la fila desde el POS o la TPV después (la cuenta revivió por
 * dinero tardío) ya no devuelven otra vez. La marca se suelta DESPUÉS de tomar las filas `Discount` (como quitar la fila: Discount
 * antes que escribir cualquier fila de la cuenta, Codex r1 #6 de D19). Devuelve lo que de verdad bajó cada contador (Codex D24 r1 #3:
 * un contador que ya estaba en 0 no «devuelve» nada).
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 * También se toman las filas `Discount` de las partes de una aplicación separada SIN marca (otra anulación puede pasarles la suya en este
 * instante), y cada parte decide después del candado (`salidaDeLaParteEnTx`).
 */
async function devolverUsosMarcadosEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  opciones: { soltarMarca: boolean },
): Promise<Map<string, number>> {
  const candidatas: ParteQueSale[] = []
  for (let despues: string | null = null; ; ) {
    const pagina: ParteQueSale[] = await tx.orderDiscount.findMany({
      where: {
        orderId,
        order: { venueId },
        discountId: { not: null },
        OR: [{ usoContado: true }, { aplicacionId: { not: null } }],
        ...(despues ? { id: { gt: despues } } : {}),
      },
      select: { id: true, orderId: true, discountId: true, aplicacionId: true, usoContado: true },
      orderBy: { id: 'asc' },
      take: PAGINA,
    })
    candidatas.push(...pagina)
    if (pagina.length < PAGINA) break
    despues = pagina[pagina.length - 1].id
  }
  // Un descuento que ya no está en el catálogo (o es de otro negocio) no tiene contador que bajar.
  const tomadas = await tomarFilas(tx, venueId, [...new Set(candidatas.map(f => f.discountId!))].sort())
  const usos = new Map<string, number>()
  const devueltas: string[] = []
  for (const f of candidatas) {
    const r = f.aplicacionId ? await salidaDeLaParteEnTx(tx, venueId, f, 'marca') : { usos: f.usoContado ? 1 : 0, propia: f.usoContado }
    if (r.usos > 0) usos.set(f.discountId!, (usos.get(f.discountId!) ?? 0) + r.usos)
    if (r.propia) devueltas.push(f.id)
  }
  const devueltos = new Map<string, number>()
  // El piso es 0, como siempre: un contador que otro camino dejó abajo de 0 queda en 0 (Codex D24 r2 #4), y lo devuelto es sólo lo que
  // de verdad bajó (r1 #3).
  for (const d of tomadas) {
    const nuevo = Math.max(0, d.currentUses - (usos.get(d.id) ?? 0))
    if (nuevo !== d.currentUses) await tx.discount.update({ where: { id: d.id }, data: { currentUses: nuevo } })
    if (d.currentUses > nuevo) devueltos.set(d.id, d.currentUses - nuevo)
  }
  if (opciones.soltarMarca && devueltas.length > 0) {
    await tx.orderDiscount.updateMany({ where: { id: { in: devueltas }, orderId }, data: { usoContado: false, usoDevueltoAlAnular: true } })
  }
  return devueltos
}

/**
 * D24 (Codex r1 #4a, r2 #5): en una cuenta que se anula, la fila del POS cuyo descuento se borró del catálogo (`discountId` en null)
 * ya no ocupa un uso (el contador se fue con el descuento): pierde la marca. Sólo escribe filas sin enlace a `Discount`.
 */
export async function soltarMarcaDeFilasSinDescuentoEnTx(tx: TxConReintento, venueId: string, orderId: string): Promise<void> {
  await tx.orderDiscount.updateMany({
    where: { orderId, order: { venueId }, usoContado: true, discountId: null },
    data: { usoContado: false },
  })
}

const sumar = (usos: Map<string, number>) => [...usos.values()].reduce((s, n) => s + n, 0)

/**
 * La cuenta se va a BORRAR (el barrido de cuentas vacías abandonadas): TODAS sus filas con `usoContado` devuelven su uso antes, en esta
 * transacción (Codex r1 #4, r2 #6: por páginas, sin tope que deje usos ocupados). Devuelve cuántos usos regresó.
 */
export async function devolverUsosDeCuentaQueSeBorraEnTx(tx: TxConReintento, venueId: string, orderId: string): Promise<number> {
  return sumar(await devolverUsosMarcadosEnTx(tx, venueId, orderId, { soltarMarca: false }))
}

/**
 * 🔴 hz:e82938e1:D24: la cuenta se ANULA sin cobrar (POS, la cola sin red `CANCEL_ORDER`, la TPV al anular todo, el panel, el MCP, los
 * vales, «Regresar saldo y cancelar»). Antes sólo regresaban los canjes de lealtad y el uso del descuento de cuenta se quedaba gastado: un
 * «primeros 100» se agotaba antes de tiempo en todas las cajas. Las filas se quedan como historia de la anulada, sin la marca.
 * Lo llama `devolverCanjesDeVentaAnuladaEnTx` (un solo lugar para todas las anulaciones), con la cuenta ya tomada (Order → Discount).
 */
export async function devolverUsosDeCuentaAnuladaEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
): Promise<{ usos: number; porDescuento: Record<string, number> }> {
  const usos = await devolverUsosMarcadosEnTx(tx, venueId, orderId, { soltarMarca: true })
  return { usos: sumar(usos), porDescuento: Object.fromEntries(usos) }
}
