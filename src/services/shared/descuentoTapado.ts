/**
 * 🔴 DINERO (hz:2eb4740a:D16): dar de cortesía un producto le quita su descuento (P5, founder 1-oct); quitar esa cortesía se lo regresa, sin
 * pedir otra autorización y aunque la promoción ya haya terminado: lo que la mesa ya tenía se respeta (como Square, visto el 29-dic-2026).
 * Antes el producto se cobraba a precio lleno sin avisar.
 *
 * Mientras tenga una cortesía de la terminal, la cuenta guarda sus descuentos como estarían sin ninguna (`RepartoDescuento.mesa`), al día en
 * cada recálculo. Dar otra o quitar cualquiera deja en la cuenta esos descuentos menos lo que tapan las que siguen (`reponerLoTapadoEnTx`):
 * quitar una deja la cuenta como si ésa nunca se hubiera dado, en cualquier orden. Los dos «Quitar» (la terminal, `removeDiscountFromOrder`,
 * y la tableta, `removeOrderDiscountInTransaction`) corren en su transacción, con la cuenta tomada.
 */
import { Prisma } from '@prisma/client'
import type { DiscountType, OrderDiscount } from '@prisma/client'
import { noRebajarDosVecesEnTx, renglonDelEspejo } from '@/services/mobile/separarCuenta/espejoDeUnRenglon'
import type { TxConReintento } from '@/utils/serializableRetry'
import { grupoDelCliente } from './decidirAutomatico'
import { descuentoDeOtraClientaWhere } from './descuentoDelCliente.service'
import { aCentavos, comoJson, leerReparto, recortarMesa, regresarSoloLoSuyo, type FilaDeLaMesa } from './repartoDescuento'
import {
  catalogoDe,
  esCortesiaDeLaTerminal,
  filaDeLaMesa,
  filasDeLaOrden,
  guardarLaMesaEnTx,
  laMesaDe,
  laMesaDeHoy,
  loQueRebajarian,
  losRegalados,
  renglonesParaReparto,
} from './repartoDescuentoTx'
import { sumarUsosDeVentaEnTx, tomarFilas } from './usoDelDescuento'

type Donde = { venueId: string; orderId: string; quien?: string | null }
/** Los descuentos de la cuenta sin sus cortesías (`mesa`) y, de sus descuentos del catálogo, los que existen todavía. */
type LaMesa = { mesa: FilaDeLaMesa[]; enCatalogo: Set<string> }

/**
 * ANTES de escribir filas de la cuenta (Order → Discount → filas, el orden de `usoDelDescuento.ts`): toma los descuentos del catálogo que
 * pueden volver o irse. Sin ninguna cortesía, la mesa es lo que hay si van a dar la primera (`alDar`); «Quitar» no tiene nada que regresar.
 */
export async function tomarLaMesaEnTx(tx: TxConReintento, venueId: string, orderId: string, alDar = false): Promise<LaMesa> {
  const filas = await filasDeLaOrden(tx, orderId)
  const guardada = filas.some(esCortesiaDeLaTerminal) ? laMesaDeHoy(filas, await renglonesParaReparto(tx, orderId)) : []
  if (guardada.length === 0 && !alDar) return { mesa: [], enCatalogo: new Set() }
  const mesa = guardada.length > 0 ? guardada : filas.flatMap(filaDeLaMesa)
  const ids = [
    ...filas.flatMap(f => (f.usoContado && f.discountId ? [f.discountId] : [])),
    ...mesa.flatMap(f => f.columnas.discountId ?? []),
  ]
  return { mesa, enCatalogo: new Set((await tomarFilas(tx, venueId, [...new Set(ids)])).map(d => d.id)) }
}

/**
 * Deja en la cuenta los descuentos de la mesa menos lo que tapan las cortesías que siguen; el recálculo de quien llama reparte lo demás. Va
 * ANTES del recorte de otra cortesía, o DESPUÉS de revertir y borrar la fila que se quita. Devuelve lo que regresó, para la bitácora, y la mesa.
 */
export async function reponerLoTapadoEnTx(
  tx: TxConReintento,
  v: Donde & LaMesa & { quitada?: OrderDiscount },
): Promise<{ regresaron: Array<{ id: string; name: string; amount: number }>; mesa: FilaDeLaMesa[] }> {
  if (v.mesa.length === 0) return { regresaron: [], mesa: [] }
  if (v.quitada && !esCortesiaDeLaTerminal(v.quitada)) {
    // Quitaron a propósito un descuento que una cortesía también tiene escondido: ya no vuelve con ella (Codex código r2 #3).
    const { id, reparto } = v.quitada
    const suyo = leerReparto(reparto)?.espejo ? null : catalogoDe(v.quitada)
    const esElMismo = (f: FilaDeLaMesa) => suyo !== null && !f.reparto.espejo && catalogoDe({ ...f.columnas, reparto: f.reparto }) === suyo
    const mesa = v.mesa.filter(f => f.id !== id && !esElMismo(f))
    await guardarLaMesaEnTx(tx, v.orderId, mesa)
    return { regresaron: [], mesa }
  }
  const filas = await filasDeLaOrden(tx, v.orderId)
  const regalados = losRegalados(filas)
  if (!v.quitada && regalados.size === 0) return { regresaron: [], mesa: v.mesa }
  const renglones = await renglonesParaReparto(tx, v.orderId)
  const comoSinElla = recortarMesa(
    v.mesa,
    renglones,
    regalados,
    [...regalados].map(id => ({ id, seQueda: true, discountAmount: 0 })),
  )
  // Quitar una cortesía nunca les sube el precio a los demás productos: si lo que ya se ve les rebaja más que la mesa sin ella, eso se queda.
  // Pasa cuando con la cortesía puesta quitaron, anularon o pusieron algo y un fijo cupo en otro producto (Codex código r4 a r6).
  const vivas = new Map(filas.flatMap(filaDeLaMesa).map(f => [f.id, f] as const))
  const vuelven = new Set(v.quitada ? Object.keys(leerReparto(v.quitada.reparto)!.renglones) : [])
  const comoSeVe = regresarSoloLoSuyo(v.mesa, comoSinElla, vivas, vuelven)
  const rebajan = (puestos: typeof comoSeVe) => loQueRebajarian(renglones, filas, puestos, vuelven)
  const quedan = rebajan(comoSeVe) > rebajan(comoSinElla) ? comoSeVe : comoSinElla
  const personas = v.mesa.flatMap(f => [f.columnas.appliedById, f.columnas.authorizedById]).filter((id): id is string => !!id)
  const membresias = new Set(
    (await tx.staffVenue.findMany({ where: { id: { in: personas } }, select: { id: true }, take: personas.length })).map(s => s.id),
  )
  const persona = (id: string | null) => (id && membresias.has(id) ? id : null)
  const regresaron: OrderDiscount[] = []
  for (const f of quedan) {
    if (!f) continue
    const viva = filas.find(x => x.id === f.id)
    const c = f.columnas
    const discountId = c.discountId && v.enCatalogo.has(c.discountId) ? c.discountId : null
    const amount = new Prisma.Decimal(f.amountCents).div(100)
    const reparto = comoJson(f.reparto)
    if (viva) {
      const nueva = await tx.orderDiscount.update({ where: { id: f.id }, data: { amount, reparto, appliedToItemIds: f.appliedToItemIds } })
      if (amount.gt(viva.amount)) regresaron.push({ ...nueva, amount: amount.minus(viva.amount) })
    } else {
      // Borrar la fila devolvió su uso (`usoContado`): al volver lo toma otra vez. Nunca se niega por el tope (regla «A»: el dueño ve el aviso).
      const usoContado = c.usoContado && discountId !== null
      if (usoContado) {
        const uso = { venueId: v.venueId, orderId: v.orderId, discountIds: [discountId], quien: v.quien, unoPorFila: true }
        await sumarUsosDeVentaEnTx(tx, uso)
      }
      const quienes = { appliedById: persona(c.appliedById), authorizedById: persona(c.authorizedById) }
      const suyas = { id: f.id, orderId: v.orderId, type: c.type as DiscountType, createdAt: new Date(c.createdAt), discountId, usoContado }
      regresaron.push(
        await tx.orderDiscount.create({ data: { ...c, ...suyas, ...quienes, amount, appliedToItemIds: f.appliedToItemIds, reparto } }),
      )
    }
    if (!f.reparto.espejo) continue
    // Un espejo duplica el descuento que vive en sus productos: también vuelve ahí.
    const yaTenia = (viva && leerReparto(viva.reparto)?.renglones) || {}
    for (const [id, cents] of Object.entries(f.reparto.renglones)) {
      if (cents === yaTenia[id]) continue
      const discountAmount = { increment: new Prisma.Decimal(cents - (yaTenia[id] ?? 0)).div(100) }
      await tx.orderItem.update({ where: { id }, data: { discountAmount, ...(discountId ? { appliedDiscountId: discountId } : {}) } })
    }
  }
  // El % de una categoría que vuelve no rebaja otra vez al producto que ya trae ese mismo descuento, llegara antes o ahora.
  await noRebajarDosVecesEnTx(
    tx,
    v.orderId,
    [...filas, ...regresaron].filter(f => renglonDelEspejo(f) !== null),
  )
  const mesa = v.mesa.map(({ escondida: _, ...f }, i) => (quedan[i] || vivas.has(f.id) ? f : { ...f, escondida: true as const }))
  await guardarLaMesaEnTx(tx, v.orderId, mesa)
  return { regresaron: regresaron.map(f => ({ id: f.id, name: f.name, amount: aCentavos(f.amount) / 100 })), mesa }
}

/**
 * La cuenta cambia de clienta: la mesa sin lo que sólo era de la que sale y una cortesía tenía escondido (`descuentosDeOtraClientaPorQuitar`,
 * misma regla que lo que sí se ve). Se decide en ese momento: al quitar la cortesía, volvería con sólo regresar a la clienta o borrar la
 * promoción del catálogo (Codex código r1 #4 y r2 #5). hz:2eb4740a:D14: tampoco el automático de un grupo que no es el de quien entra.
 * `null` = nada que quitarle.
 */
export async function laMesaSinLoDeOtraClientaEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  sale: string | null,
  entra: string | null,
): Promise<FilaDeLaMesa[] | null> {
  const mesa = laMesaDe(await filasDeLaOrden(tx, orderId))
  const ids = mesa.flatMap(f => (f.escondida ? (f.columnas.discountId ?? []) : []))
  if (ids.length === 0) return null
  const suyos = sale
    ? await tx.discount.findMany({
        where: {
          id: { in: ids },
          AND: [descuentoDeOtraClientaWhere(venueId, entra), { customerDiscounts: { some: { customerId: sale } } }],
        },
        select: { id: true },
        take: ids.length,
      })
    : []
  const deGrupo = await tx.discount.findMany({
    where: { venueId, id: { in: ids }, customerGroupId: { not: null } },
    select: { id: true, customerGroupId: true },
    take: ids.length,
  })
  const elDeQuienEntra = deGrupo.length > 0 ? await grupoDelCliente(tx, venueId, entra) : null
  const [ajenos, deOtroGrupo] = [suyos, deGrupo.filter(d => d.customerGroupId !== elDeQuienEntra)].map(ds => new Set(ds.map(d => d.id)))
  const quedan = mesa.filter(({ escondida, columnas: c, reparto }) => {
    if (!escondida || !c.discountId || c.isManual) return true
    return !(c.isAutomatic && reparto.espejo ? deOtroGrupo : ajenos).has(c.discountId)
  })
  return quedan.length < mesa.length ? quedan : null
}
