/**
 * 🔴 DINERO (hz:2eb4740a:D16): dar de cortesía un producto le quita su descuento (P5, founder 1-oct); quitar esa cortesía se lo regresa tal
 * como estaba, sin pedir otra autorización y aunque la promoción ya haya terminado: lo que la mesa ya tenía se respeta (como Square, visto el
 * 29-dic-2026). Antes el producto se cobraba a precio lleno sin avisar.
 *
 * Lo tapado lo guarda `compItems` en la fila de la cortesía (`reparto.tapado`), y lo que daba cada fijo antes de la primera, en su propia fila
 * (`recordarLoDeLaMesaEnTx`). Los dos «Quitar» (la terminal, `removeDiscountFromOrder`, y la tableta, `removeOrderDiscountInTransaction`)
 * llaman a `tomarLoTapadoEnTx` y `reponerLoTapadoEnTx` en su transacción, con la cuenta tomada. Con varias cortesías, quitar una deja la
 * cuenta como si ésa nunca se hubiera dado, en cualquier orden.
 */
import { Prisma } from '@prisma/client'
import type { DiscountType, OrderDiscount } from '@prisma/client'
import { noRebajarDosVecesEnTx, renglonDelEspejo } from '@/services/mobile/separarCuenta/espejoDeUnRenglon'
import type { TxConReintento } from '@/utils/serializableRetry'
import { descuentoDeOtraClientaWhere } from './descuentoDelCliente.service'
import {
  aCentavos,
  capacidadRestante,
  comoJson,
  leerReparto,
  seRecalculaComoPorcentajeDeCuenta,
  seRecalculaDentroDeSuAmbito,
  type LoTapado,
  type RepartoDescuento,
} from './repartoDescuento'
import { filasDeLaOrden, renglonesParaReparto } from './repartoDescuentoTx'
import { sumarUsosDeVentaEnTx, tomarFilas } from './usoDelDescuento'

/** La cortesía de la terminal que sigue en la cuenta. */
const esCortesia = (f: Pick<OrderDiscount, 'isComp' | 'type' | 'reparto'>) =>
  f.isComp && f.type === 'COMP' && !!leerReparto(f.reparto)?.espejo

/**
 * ANTES del recorte de una cortesía: cada descuento fijo anota lo que da (`deLaMesa`). Al regalar un producto, un % con tope se recarga en los
 * demás y a un fijo de otro ya no le cabe todo o se reparte distinto (Codex plan r1 #1, código r1 #2 y #3). Si ya hay una cortesía, vale lo
 * anotado con la primera. No la lleva la parte de una cuenta separada (T-S: guarda lo suyo), ni un % que se calcula solo.
 */
export async function recordarLoDeLaMesaEnTx(tx: TxConReintento, orderId: string): Promise<void> {
  const filas = await filasDeLaOrden(tx, orderId)
  const hayOtra = filas.some(esCortesia)
  for (const f of filas) {
    const r = leerReparto(f.reparto)
    if (!r || r.espejo || f.aplicacionId || (hayOtra && r.deLaMesa)) continue
    if (seRecalculaDentroDeSuAmbito(f) || seRecalculaComoPorcentajeDeCuenta(f)) continue
    const deLaMesa = { importe: aCentavos(f.amount), renglones: r.renglones, ...(r.extras ? { extras: r.extras } : {}) }
    await tx.orderDiscount.update({ where: { id: f.id }, data: { reparto: comoJson({ ...r, deLaMesa }) } })
  }
}

/**
 * ANTES de escribir filas de la cuenta (Order → Discount → filas, el orden de `usoDelDescuento.ts`): toma los descuentos del catálogo que van
 * a volver y dice cuáles existen todavía.
 */
export async function tomarLoTapadoEnTx(tx: TxConReintento, venueId: string, fila: Pick<OrderDiscount, 'reparto'>): Promise<Set<string>> {
  const ids = (leerReparto(fila.reparto)?.tapado?.filas ?? []).flatMap(t => t.columnas.discountId ?? [])
  return new Set((await tomarFilas(tx, venueId, [...new Set(ids)])).map(d => d.id))
}

/**
 * DESPUÉS de revertir y borrar la fila que se quita, y ANTES del recálculo de quien llama. Repone sólo lo de los productos que siguen en esa
 * cortesía, sin pasar de lo que les cabe. Una fila que sigue en la cuenta recupera su parte; una que ya no está vuelve con su `id` y su hora.
 * Devuelve lo que regresó, para la bitácora.
 */
export async function reponerLoTapadoEnTx(
  tx: TxConReintento,
  v: { venueId: string; orderId: string; quitada: OrderDiscount; enCatalogo: Set<string>; quien?: string | null },
): Promise<Array<{ id: string; name: string; amount: number }>> {
  const filas = await filasDeLaOrden(tx, v.orderId)
  // Quitaron a propósito un descuento que otra cortesía de la cuenta tiene tapado en parte: ya no vuelve con ella.
  for (const f of filas) {
    const reparto = leerReparto(f.reparto)
    if (!reparto?.tapado?.filas.some(t => t.id === v.quitada.id)) continue
    const { tapado, ...resto } = reparto
    const quedan = tapado.filas.filter(t => t.id !== v.quitada.id)
    const nuevo: RepartoDescuento = quedan.length > 0 ? { ...resto, tapado: { ...tapado, filas: quedan } } : resto
    await tx.orderDiscount.update({ where: { id: f.id }, data: { reparto: comoJson(nuevo) } })
  }

  if (!esCortesia(v.quitada)) return []
  const { tapado } = leerReparto(v.quitada.reparto)!
  const regresaron = tapado ? await regresarFilasEnTx(tx, { ...v, filas, tapado }) : []
  await volverALoDeLaMesaEnTx(tx, v.orderId, filas.some(esCortesia))
  return regresaron.map(f => ({ id: f.id, name: f.name, amount: Number(f.amount) }))
}

/** Las filas que la cortesía tapó: la que sigue en la cuenta recupera a sus productos; la que ya no está vuelve con su `id` y su hora. */
async function regresarFilasEnTx(
  tx: TxConReintento,
  v: { venueId: string; orderId: string; enCatalogo: Set<string>; quien?: string | null; filas: OrderDiscount[]; tapado: LoTapado },
): Promise<OrderDiscount[]> {
  const { filas, tapado } = v
  const catalogoDe = (f: { discountId: string | null; reparto: unknown }) => f.discountId ?? leerReparto(f.reparto)?.descuentoId ?? null
  const ajenos = await deLaClientaQueSalioEnTx(tx, v.venueId, v.orderId, tapado)
  const personas = tapado.filas.flatMap(t => [t.columnas.appliedById, t.columnas.authorizedById]).filter((id): id is string => !!id)
  const membresias = new Set(
    (await tx.staffVenue.findMany({ where: { id: { in: personas } }, select: { id: true }, take: personas.length })).map(s => s.id),
  )
  // Lo que le cabe a cada producto después de lo demás que va dirigido a él. Lo de toda la cuenta no cuenta: se reparte después.
  const cabe = capacidadRestante(
    await renglonesParaReparto(tx, v.orderId),
    filas.filter(f => leerReparto(f.reparto)?.alcance === 'DIRIGIDO'),
  )
  const regresaron: OrderDiscount[] = []
  for (const t of tapado.filas) {
    const c = t.columnas
    const viva = filas.find(f => f.id === t.id)
    if (!viva && t.soloSiVive) continue
    if (c.discountId && ajenos.has(c.discountId) && !c.isManual && !(c.isAutomatic && t.reparto.espejo)) continue
    // Un descuento va una sola vez por cuenta («Este descuento ya está en la cuenta»): si lo volvieron a poner, o ya volvió con otra cortesía,
    // manda el que está (Codex código r1 #1). El de un solo producto sí vuelve: lo cuida `noRebajarDosVecesEnTx`.
    const suyo = catalogoDe({ discountId: c.discountId, reparto: t.reparto })
    const yaEsta = (f: OrderDiscount) => f.id !== t.id && leerReparto(f.reparto)?.espejo === false && catalogoDe(f) === suyo
    if (!t.reparto.espejo && suyo !== null && filas.some(yaEsta)) continue

    const partes = Object.fromEntries(
      Object.entries(t.renglones)
        .filter(([id]) => cabe.has(id))
        .map(([id, cents]) => [id, Math.min(cents, Math.max(0, cabe.get(id)!))] as const),
    )
    const ids = Object.keys(partes)
    if (ids.length === 0) continue
    for (const id of ids) cabe.set(id, cabe.get(id)! - partes[id])
    const pesos = new Prisma.Decimal(Object.values(partes).reduce((s, x) => s + x, 0)).div(100)
    const discountId = c.discountId && v.enCatalogo.has(c.discountId) ? c.discountId : null
    const vivo = viva ? leerReparto(viva.reparto) : null
    const extras = t.reparto.extras && {
      ...vivo?.extras,
      ...Object.fromEntries(ids.flatMap(id => (t.reparto.extras![id] ? [[id, t.reparto.extras![id]] as const] : []))),
    }
    const reparto = comoJson({
      ...(vivo ?? t.reparto),
      renglones: { ...vivo?.renglones, ...Object.fromEntries(ids.map(id => [id, (vivo?.renglones[id] ?? 0) + partes[id]] as const)) },
      ...(extras ? { extras } : {}),
    })
    const suyos = [...new Set([...(viva?.appliedToItemIds ?? []), ...t.appliedToItemIds.filter(id => id in partes)])]
    if (viva) {
      const data = { amount: viva.amount.plus(pesos), appliedToItemIds: suyos, reparto }
      regresaron.push({ ...(await tx.orderDiscount.update({ where: { id: viva.id }, data })), amount: pesos })
    } else {
      // Borrar la fila devolvió su uso (`usoContado`): al volver lo toma otra vez. Nunca se niega por el tope (regla «A»: el dueño ve el aviso).
      const usoContado = c.usoContado && discountId !== null
      if (usoContado)
        await sumarUsosDeVentaEnTx(tx, {
          venueId: v.venueId,
          orderId: v.orderId,
          discountIds: [discountId],
          quien: v.quien,
          unoPorFila: true,
        })
      const persona = (id: string | null) => (id && membresias.has(id) ? id : null)
      regresaron.push(
        await tx.orderDiscount.create({
          data: {
            ...c,
            id: t.id,
            orderId: v.orderId,
            type: c.type as DiscountType,
            createdAt: new Date(c.createdAt),
            discountId,
            usoContado,
            appliedById: persona(c.appliedById),
            authorizedById: persona(c.authorizedById),
            amount: pesos,
            appliedToItemIds: suyos,
            reparto,
          },
        }),
      )
    }
    if (!t.reparto.espejo) continue
    // Un espejo duplica el descuento que vive en su producto: también vuelve ahí.
    for (const id of ids) {
      await tx.orderItem.update({
        where: { id },
        data: {
          discountAmount: { increment: new Prisma.Decimal(partes[id]).div(100) },
          ...(discountId ? { appliedDiscountId: discountId } : {}),
        },
      })
    }
  }
  // El % de una categoría que vuelve no rebaja otra vez al producto que ya trae ese mismo descuento, llegara antes o ahora.
  await noRebajarDosVecesEnTx(
    tx,
    v.orderId,
    [...filas, ...regresaron].filter(f => renglonDelEspejo(f) !== null),
  )
  return regresaron
}

/**
 * Al dar y al quitar una cortesía, ANTES del recálculo: cada fijo vuelve a lo que daba antes de la primera, en lo que hoy no es cortesía, y el
 * recálculo lo baja a lo que quepa. Sin más cortesías, se olvida.
 */
export async function volverALoDeLaMesaEnTx(tx: TxConReintento, orderId: string, quedaOtra: boolean): Promise<void> {
  const seCobran = new Set((await renglonesParaReparto(tx, orderId)).filter(x => !x.isCortesia).map(x => x.id))
  for (const f of await filasDeLaOrden(tx, orderId)) {
    const { deLaMesa, ...r } = leerReparto(f.reparto) ?? ({} as RepartoDescuento)
    if (!deLaMesa || f.aplicacionId) continue // separada mientras tanto: guarda lo suyo (T-S)
    const siguen = <T>(mapa: Record<string, T>) => Object.fromEntries(Object.entries(mapa).filter(([id]) => seCobran.has(id)))
    // Uno de toda la cuenta no va a productos: conserva su importe y el recálculo lo reparte.
    const renglones = r.alcance === 'CUENTA' ? deLaMesa.renglones : siguen(deLaMesa.renglones)
    const suma = (mapa: Record<string, number>) => Object.values(mapa).reduce((s, c) => s + c, 0)
    const importe = deLaMesa.importe - suma(deLaMesa.renglones) + suma(renglones)
    const reparto = { ...r, renglones, ...(deLaMesa.extras ? { extras: siguen(deLaMesa.extras) } : {}), ...(quedaOtra ? { deLaMesa } : {}) }
    await tx.orderDiscount.update({
      where: { id: f.id },
      data: { amount: new Prisma.Decimal(importe).div(100), reparto: comoJson(reparto) },
    })
  }
}

/** Si la cuenta cambió de clienta, los descuentos que sólo eran de la que salió (la regla de `descuentosDeOtraClientaPorQuitar`). */
async function deLaClientaQueSalioEnTx(tx: TxConReintento, venueId: string, orderId: string, tapado: LoTapado): Promise<Set<string>> {
  if (!tapado.clienteId) return new Set()
  const { customerId } = await tx.order.findFirstOrThrow({ where: { id: orderId, venueId }, select: { customerId: true } })
  if (customerId === tapado.clienteId) return new Set()
  const ids = tapado.filas.flatMap(t => t.columnas.discountId ?? [])
  const suyos = await tx.discount.findMany({
    where: {
      id: { in: ids },
      AND: [descuentoDeOtraClientaWhere(venueId, customerId), { customerDiscounts: { some: { customerId: tapado.clienteId } } }],
    },
    select: { id: true },
    take: ids.length,
  })
  return new Set(suyos.map(d => d.id))
}
