/**
 * IVA por producto, bloque B2: lecturas y la ÚNICA escritura de repartos, con la transacción de quien YA tiene el candado de
 * la orden (o la está creando en privado). Lecturas acotadas a UNA orden; inventariadas en `findManySinTopeGuard`.
 */
import { Prisma } from '@prisma/client'
import { BadRequestError } from '../../errors/AppError'
import { repartirProporcional } from '../fiscal/ivaMath'
import { buildItemDiscountRow } from './discount.service'
import { devolverUsoDeLaFilaQueSeQuitaEnTx, tomarFilas } from './usoDelDescuento'
import type { TxConReintento } from '@/utils/serializableRetry'
import {
  aCentavos,
  comoJson,
  capacidadRestante,
  cuentaLlena,
  impuestoQueSeLlevan,
  importesDeLasFilas,
  leerReparto,
  loAgregado,
  mismoReparto,
  nuevoRepartoDirigido,
  recorteDeFila,
  reduccionDeImpuestoCobrado,
  reduccionesQueNoVuelven,
  regaladoPorRenglon,
  repartosDeLaOrden,
  type FilaParaReparto,
  type FilaTapada,
  type RenglonParaReparto,
  type RepartoDescuento,
} from './repartoDescuento'

export const RENGLON_PARA_REPARTO_SELECT = {
  id: true,
  total: true,
  discountAmount: true,
  orderPromotionId: true,
  isCortesia: true,
  taxAmount: true,
  productId: true,
  product: { select: { categoryId: true } },
  // hz:433063d4:D18: el renglón del paquete no recibe descuento de cuenta (`baseSinPaquete.ts`).
  creditPackId: true,
} as const satisfies Prisma.OrderItemSelect

/**
 * R3-2 (spec §4.1): quitar una fila ESPEJO quita también el descuento que duplicaba en su renglón, en la misma transacción.
 * Con reparto, manda `reparto.espejo`; sin reparto (fila de antes de B2) se reconoce la forma de los dos escritores de
 * espejos: la de `buildItemDiscountRow` (un renglón ligado al mismo descuento) y la cortesía de «Cobrar» (COMP sin
 * `discountId` sobre renglones en cortesía). Devuelve los renglones que cambió.
 */
export async function revertirDescuentoDelRenglon(
  tx: Prisma.TransactionClient,
  orderId: string,
  fila: {
    id: string
    discountId?: string | null
    type?: string
    isComp?: boolean
    amount: unknown
    appliedToItemIds?: string[] | null
    reparto?: unknown
  },
): Promise<string[]> {
  const reparto = leerReparto(fila.reparto)
  if (reparto && !reparto.espejo) return []
  const ids = reparto ? Object.keys(reparto.renglones) : (fila.appliedToItemIds ?? [])
  if (ids.length === 0) return []
  const renglones = await tx.orderItem.findMany({
    where: { orderId, id: { in: ids } },
    select: { id: true, discountAmount: true, appliedDiscountId: true, isCortesia: true },
    take: ids.length,
  })
  const liga = fila.discountId ?? null
  const cortesiaDeCobrar = fila.isComp === true && fila.type === 'COMP'
  const formaVieja =
    !reparto &&
    ((ids.length === 1 && liga !== null && renglones[0]?.appliedDiscountId === liga) ||
      // Codex r1 P2: la cortesía de «Cobrar» nunca lleva `discountId`; una fila COMP del catálogo (de cuenta) sí, y sus
      // renglones pueden tener una cortesía INDEPENDIENTE que no se toca.
      (cortesiaDeCobrar && liga === null && renglones.length === ids.length && renglones.every(x => x.isCortesia)))
  if (!reparto && !formaVieja) return []
  const tocados: string[] = []
  for (const x of renglones) {
    const quitar = reparto ? (reparto.renglones[x.id] ?? 0) : Math.min(aCentavos(x.discountAmount), aCentavos(fila.amount))
    const queda = Math.max(0, aCentavos(x.discountAmount) - quitar)
    // F2b: el espejo que normaliza `conservarDescuentoHistorico` no lleva `discountId`; si deja el renglón sin descuento, la liga
    // del renglón al catálogo ya no describe nada y se limpia igual.
    const sueltaLiga = x.appliedDiscountId !== null && (x.appliedDiscountId === liga || (liga === null && queda === 0))
    await tx.orderItem.update({
      where: { id: x.id },
      data: {
        discountAmount: new Prisma.Decimal(queda).div(100),
        ...(sueltaLiga ? { appliedDiscountId: null } : {}),
        ...(cortesiaDeCobrar && x.isCortesia && x.appliedDiscountId === null ? { isCortesia: false, cortesiaReason: null } : {}),
      },
    })
    tocados.push(x.id)
  }
  return tocados
}

export function renglonesParaReparto(tx: Prisma.TransactionClient, orderId: string): Promise<RenglonParaReparto[]> {
  return tx.orderItem.findMany({ where: { orderId }, select: RENGLON_PARA_REPARTO_SELECT })
}

/** Las filas de descuento de UNA orden, bajo el candado de quien llama. */
export function filasDeLaOrden(tx: Prisma.TransactionClient, orderId: string) {
  return tx.orderDiscount.findMany({ where: { orderId } })
}

/**
 * D16 (Codex r6 #1): lo que el recálculo (`recalculateOrderTotals`) mediría de la cuenta —subtotal de los renglones y descuento con
 * la regla de `importesDeLasFilas`—, SIN escribir ni sincronizar repartos. La compra mínima de la cortesía sin tope se mide con esto
 * antes de regalar: recalcular ahí desligaba un % por categoría que la cortesía todavía tenía que retirar.
 */
export async function medirCuentaSinEscribir(tx: Prisma.TransactionClient, orderId: string) {
  const renglones = await renglonesParaReparto(tx, orderId)
  const { descuento } = importesDeLasFilas(renglones, await filasDeLaOrden(tx, orderId))
  return { renglones, subtotal: renglones.reduce((s, r) => s + Number(r.total), 0), descuento }
}

/**
 * Revisión final de B2 (Codex r1 P1): `Order.discountAmount` puede traer más que la suma de sus filas — una orden anterior a
 * B2 (descuento sólo en la cabecera), un `applyDiscount` sin renglones, la cortesía de `compItems` (hasta B2c), delivery o
 * POS importado. Los recálculos reconstruyen la cabecera desde las filas en cuanto existe UNA, así que la primera fila nueva
 * borraría ese resto (cobro de más). Quien va a crear una fila sobre una orden existente llama esto ANTES, con el tx y bajo
 * el candado que ya tiene, y con la cabecera que leyó bajo él: el resto (centavos enteros, sólo si es mayor que 0) queda en
 * su propia fila FIJA, SIN reparto (D8: importe congelado, nunca se re-deriva ni se le inventa a qué renglones tocó).
 *
 * B2c F2 (Codex r1 #3, #4): ANTES de congelarlo, la parte del resto que es de un renglón IDENTIFICABLE gana su fila espejo — la
 * cortesía vieja de la terminal (COMP, como `compItems`) y el descuento propio de un renglón que no es de promoción (como
 * `buildItemDiscountRow`; la regla de `descuentoPropio` del vale), con total y descuento > 0 y sin espejo (forma nueva o las
 * dos viejas de `revertirDescuentoDelRenglon`) —, tomando sólo del resto y por id. Así el recorte retira ese descuento al borrar
 * el renglón y el vale no lo cuenta dos veces. El cobro no cambia: Σ filas = la cabecera de antes.
 */
export async function conservarDescuentoHistorico(
  tx: Prisma.TransactionClient,
  orderId: string,
  descuentoDeCabecera: unknown,
): Promise<void> {
  const filas = await filasDeLaOrden(tx, orderId)
  let resto = aCentavos(descuentoDeCabecera) - filas.reduce((s, f) => s + aCentavos(f.amount), 0)
  if (resto <= 0) return
  const renglones = await tx.orderItem.findMany({
    where: { orderId },
    select: {
      id: true,
      total: true,
      discountAmount: true,
      orderPromotionId: true,
      isCortesia: true,
      cortesiaReason: true,
      appliedDiscountId: true,
      appliedDiscount: { select: { id: true, type: true, name: true, value: true, compReason: true } },
    },
  })
  const espejados = renglonesConEspejo(filas, renglones)
  for (const r of [...renglones].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (resto <= 0) break
    if (aCentavos(r.total) <= 0 || aCentavos(r.discountAmount) <= 0 || espejados.has(r.id)) continue
    if (!r.isCortesia && r.orderPromotionId) continue
    const cents = Math.min(aCentavos(r.discountAmount), resto)
    resto -= cents
    const monto = new Prisma.Decimal(cents).div(100)
    await tx.orderDiscount.create({
      data: r.isCortesia
        ? {
            orderId,
            type: 'COMP',
            name: 'Cortesía',
            value: new Prisma.Decimal(100),
            amount: monto,
            taxReduction: 0,
            isComp: true,
            isManual: true,
            compReason: r.cortesiaReason,
            appliedById: null,
            appliedToItemIds: [r.id],
            reparto: comoJson(nuevoRepartoDirigido(monto, { [r.id]: monto }, { espejo: true })),
          }
        : buildItemDiscountRow({
            orderId,
            itemId: r.id,
            // F2b (Codex r2): SIN `discountId` aunque venga del catálogo — este espejo nunca consumió un uso; ligado, quitarlo lo
            // «devolvía» (`currentUses` −1) y contaba como uso del cliente. Del catálogo conserva nombre, tipo y valor.
            discount: r.appliedDiscount
              ? { ...r.appliedDiscount, id: null }
              : { id: null, type: 'FIXED_AMOUNT', name: 'Descuento del artículo', value: monto },
            discountAmountPesos: cents / 100,
            appliedById: null,
          }),
    })
  }
  if (resto <= 0) return
  const monto = new Prisma.Decimal(resto).div(100)
  await tx.orderDiscount.create({
    data: { orderId, type: 'FIXED_AMOUNT', name: 'Descuento anterior', value: monto, amount: monto, taxReduction: 0, isManual: true },
  })
}

/** Los renglones cuyo descuento ya duplica una fila espejo: con reparto, la marca; sin él, las dos formas viejas de revertir. */
function renglonesConEspejo(
  filas: Array<{ type: string; isComp: boolean; discountId: string | null; appliedToItemIds: string[]; reparto: unknown }>,
  renglones: Array<{ id: string; appliedDiscountId: string | null; isCortesia: boolean }>,
): Set<string> {
  const porId = new Map(renglones.map(r => [r.id, r] as const))
  const con = new Set<string>()
  for (const f of filas) {
    const reparto = leerReparto(f.reparto)
    const ids = f.appliedToItemIds ?? []
    if (reparto) {
      if (reparto.espejo) Object.keys(reparto.renglones).forEach(id => con.add(id))
    } else if (ids.length === 1 && f.discountId && porId.get(ids[0])?.appliedDiscountId === f.discountId) con.add(ids[0])
    else if (f.isComp && f.type === 'COMP' && !f.discountId && ids.length > 0 && ids.every(id => porId.get(id)?.isCortesia))
      ids.forEach(id => con.add(id))
  }
  return con
}

/**
 * Deja los repartos de la orden en su forma canónica. Quien ya leyó renglones y filas los pasa (un recálculo, que además pasa
 * los importes que re-derivó); si no, se leen aquí. UNA actualización por fila: el importe re-derivado (siempre que lo haya,
 * como hoy), el reparto (si cambió) y la reducción de impuesto de D16 (si cambió). Lo que esa reducción devuelve a
 * `Order.taxAmount` (o le quita) se escribe aquí mismo y se devuelve en `impuestoDevuelto`: quien guarda el total lo suma.
 * Un error de base sale tal cual.
 */
export async function sincronizarRepartos(
  tx: Prisma.TransactionClient,
  orderId: string,
  o: { renglones?: RenglonParaReparto[]; filas?: FilaParaReparto[]; montosRederivados?: ReadonlyMap<string, number> } = {},
): Promise<{ repartos: Map<string, RepartoDescuento>; impuestoDevuelto: Prisma.Decimal }> {
  const renglones = o.renglones ?? (await renglonesParaReparto(tx, orderId))
  const leidas = o.filas ?? (await filasDeLaOrden(tx, orderId))
  const montos = o.montosRederivados ?? new Map<string, number>()
  const filas = leidas.map(f => (montos.has(f.id) ? { ...f, amount: montos.get(f.id) } : f))
  const finales = repartosDeLaOrden(renglones, filas, { rederivadas: new Set(montos.keys()) })
  // B2b (D16; Codex r1 #3, r2 N3, r3 V3/V4): la reducción de una fila que PARTICIPA en D16 (su reparto lo marca; la guardada
  // puede ser 0) se recalcula en CADA sincronización si la orden cobra el impuesto aparte —aunque su reparto no cambie: D16
  // depende también del importe y del impuesto de cada renglón (V4)— y éste es el ÚNICO lugar que la escribe, también la
  // primera vez: la fila nueva del motor nace en 0 (V3). Se escribe sólo si cambia, y la diferencia vuelve a `Order.taxAmount`
  // aquí mismo. Las que no participan (las viejas del 16 % incluidas) conservan lo que restaron. El tope de cabecera se gasta
  // en orden de `id` (preflight R-8: determinista; sólo pesa si la cabecera topa).
  const nuevasReducciones = new Map<string, number>()
  let impuestoDevuelto = new Prisma.Decimal(0)
  const participan = filas.filter(f => finales.get(f.id)?.reduceImpuesto === true).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  if (participan.length > 0) {
    const orden = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { contratoDePrecio: true, taxAmount: true } })
    if (orden.contratoDePrecio === 'IVA_APARTE') {
      const guardadaDe = (f: FilaParaReparto) => new Prisma.Decimal(String(f.taxReduction ?? 0))
      let disponible = participan.reduce((s, f) => s.plus(guardadaDe(f)), new Prisma.Decimal(orden.taxAmount))
      // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
      // Una parte de una aplicación ya separada guarda sus centavos de IVA por renglón: se suman los de sus renglones que siguen en la
      // cuenta y nunca se recalculan (recalcular por parte redondea cada una por su lado y la suma ya no da la de antes: 1.93 + 1.92).
      const vivos = new Set(renglones.map(r => r.id))
      for (const f of participan) {
        // Lo que llegó DESPUÉS de separar, o ya no vale lo mismo, resta el IVA cobrado de lo que recibió: un solo redondeo, y se anota por
        // renglón junto a lo guardado (Σ = `taxReduction`). Cada pasada lo calcula otra vez.
        const parte = finales.get(f.id)!
        const nuevos = loAgregado(parte)
        if (nuevos.length > 0) {
          const guardado = Object.values(parte.reduccionPorRenglon ?? {}).reduce((s, c) => s + c, 0)
          const resta = (de: Array<[string, number]>, tope?: Prisma.Decimal) =>
            aCentavos(reduccionDeImpuestoCobrado(orden.contratoDePrecio, Object.fromEntries(de), renglones, tope))
          const partes = repartirProporcional(
            resta(nuevos, disponible.minus(new Prisma.Decimal(guardado).div(100))),
            nuevos.map(n => resta([n])),
          )
          const reduccionPorRenglon = {
            ...parte.reduccionPorRenglon,
            ...Object.fromEntries(nuevos.map(([id], i) => [id, partes[i]] as const)),
          }
          finales.set(f.id, { ...parte, reduccionPorRenglon })
        }
        const final = finales.get(f.id)!
        let nueva: number
        if (final.reduccionPorRenglon) {
          const guardada = Object.entries(final.reduccionPorRenglon).filter(([id]) => vivos.has(id))
          const cents = guardada.map(([, c]) => c)
          // Con casi todo rebajado, las filas juntas pueden restar por redondeo un centavo más que el IVA de la cuenta: también se le quita a
          // su renglón (Σ = `taxReduction`), o volver a separar la cuenta truena (`partirDescuento`).
          const cabe = Math.min(
            cents.reduce((s, c) => s + c, 0),
            Math.max(0, disponible.times(100).round().toNumber()),
          )
          const partes = repartirProporcional(cabe, cents)
          finales.set(f.id, { ...final, reduccionPorRenglon: Object.fromEntries(guardada.map(([id], i) => [id, partes[i]] as const)) })
          nueva = cabe / 100
        } else nueva = reduccionDeImpuestoCobrado(orden.contratoDePrecio, final.renglones, renglones, disponible)
        disponible = disponible.minus(nueva)
        if (guardadaDe(f).equals(nueva)) continue
        nuevasReducciones.set(f.id, nueva)
        impuestoDevuelto = impuestoDevuelto.plus(guardadaDe(f)).minus(nueva)
      }
    }
  }
  for (const fila of filas) {
    const final = finales.get(fila.id)
    const cambia = final && !mismoReparto(leerReparto(fila.reparto), final)
    const data: Prisma.OrderDiscountUpdateInput = {}
    if (montos.has(fila.id)) data.amount = montos.get(fila.id)
    if (cambia) data.reparto = comoJson(final)
    if (nuevasReducciones.has(fila.id)) data.taxReduction = nuevasReducciones.get(fila.id)
    if (Object.keys(data).length > 0) await tx.orderDiscount.update({ where: { id: fila.id }, data })
  }
  if (!impuestoDevuelto.isZero()) await tx.order.update({ where: { id: orderId }, data: { taxAmount: { increment: impuestoDevuelto } } })
  return { repartos: finales, impuestoDevuelto }
}

/**
 * El rechazo de una cuenta con un descuento que restó IVA con la regla anterior (`reduccionesQueNoVuelven`): su IVA no se sabe repartir
 * por producto. Lo comparten quitar un producto y separar la cuenta, con el mismo texto y código.
 */
export function rechazarSiRestaronIvaConLaReglaAnterior(heredadas: Array<{ id: string; name?: string | null }>): void {
  if (heredadas.length > 0) {
    throw new BadRequestError(
      'Esta cuenta tiene un descuento que restó IVA con la regla anterior. Quita primero ese descuento (su IVA regresa a la cuenta) y vuelve a intentarlo.',
      'DESCUENTO_CON_IVA_ANTERIOR',
      { descuentos: heredadas.map(f => ({ id: f.id, name: f.name })) },
    )
  }
}

/**
 * R9 (Codex r4 R4-1): baja `Order.taxAmount` por el IVA que se llevan los renglones que SALEN, en la transacción y bajo el
 * candado de quien llama, y devuelve lo retirado (≥ 0; ya escrito). Quien llama la corre ANTES de cualquier devolución o
 * re-reparto de reducciones (el recorte de B2c, `sincronizarRepartos`): así ninguno cuenta como disponible el IVA de lo que se
 * va. Sin IVA en lo que sale —toda venta nativa— no lee ni escribe nada. Con una reducción heredada en la orden rechaza la
 * operación ANTES de escribir (Codex r5 #1): el operador quita primero ese descuento, que devuelve lo suyo.
 */
export async function retirarImpuestoDeRenglones(
  tx: Prisma.TransactionClient,
  orderId: string,
  salen: Array<{ taxAmount?: unknown }>,
): Promise<Prisma.Decimal> {
  const cero = new Prisma.Decimal(0)
  if (!salen.some(r => new Prisma.Decimal(String(r.taxAmount ?? 0)).gt(0))) return cero
  const orden = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { contratoDePrecio: true, taxAmount: true } })
  if (orden.contratoDePrecio === 'IVA_INCLUIDO') return cero
  const filas = await filasDeLaOrden(tx, orderId)
  const heredadas = reduccionesQueNoVuelven(orden.contratoDePrecio, filas)
  rechazarSiRestaronIvaConLaReglaAnterior(heredadas)
  // Ya sin heredadas, toda reducción que quede vuelve en esta transacción (la sincronización o el recorte la recalculan).
  const retirado = impuestoQueSeLlevan(
    orden.contratoDePrecio,
    { taxAmount: orden.taxAmount, reduccionesQueVuelven: filas.map(f => f.taxReduction) },
    salen,
  )
  if (retirado.gt(0)) await tx.order.update({ where: { id: orderId }, data: { taxAmount: { increment: retirado.negated() } } })
  return retirado
}

/**
 * hz:2eb4740a:D16: la foto de lo que una cortesía le quita a una fila, para reponerlo si se arrepienten. No la llevan: la parte de una cuenta
 * separada (T-S: su fila se queda y guarda lo suyo), un cupón (es de toda la cuenta) ni una fila de antes de B2 (sin reparto por producto).
 */
function taparFila(fila: Prisma.OrderDiscountGetPayload<object>, regalados: string[], esPremio: boolean): FilaTapada[] {
  const reparto = leerReparto(fila.reparto)
  if (reparto?.alcance !== 'DIRIGIDO' || fila.aplicacionId || fila.couponCodeId) return []
  const esCanje = esPremio || fila.loyaltyTransactionId !== null
  return [
    {
      id: fila.id,
      renglones: Object.fromEntries(Object.entries(reparto.renglones).filter(([id]) => regalados.includes(id))),
      reparto,
      appliedToItemIds: fila.appliedToItemIds,
      ...(esCanje ? { soloSiVive: true as const } : {}),
      columnas: {
        discountId: fila.discountId,
        type: fila.type,
        name: fila.name,
        nameMayBeInternal: fila.nameMayBeInternal,
        value: fila.value.toString(),
        isComp: fila.isComp,
        compReason: fila.compReason,
        isAutomatic: fila.isAutomatic,
        isManual: fila.isManual,
        usoContado: fila.usoContado,
        usoDevueltoAlAnular: fila.usoDevueltoAlAnular,
        reason: fila.reason,
        reasonComment: fila.reasonComment,
        appliedById: fila.appliedById,
        authorizedById: fila.authorizedById,
        createdAt: fila.createdAt.toISOString(),
      },
    },
  ]
}

/**
 * hz:2eb4740a:D16 (Codex plan r1 #1): al regalar un producto, un % con tope se recarga en los demás y a un fijo de otro producto ya no le cabe
 * todo; baja y nunca sube solo (`guardaLoQueCabe`). Lo que perdió también vuelve al quitar la cortesía; el recálculo lo topa a lo que quepa.
 */
export function conLoQueBajo(
  tapadas: FilaTapada[],
  antes: Awaited<ReturnType<typeof filasDeLaOrden>>,
  despues: ReadonlyMap<string, RepartoDescuento>,
  regalados: string[],
): FilaTapada[] {
  const todas = [...tapadas]
  for (const fila of antes) {
    const [tenia, quedo] = [leerReparto(fila.reparto), despues.get(fila.id)]
    if (!tenia?.guardaLoQueCabe || !quedo) continue
    const cambio = Object.entries(tenia.renglones)
      .filter(([id]) => !regalados.includes(id))
      .map(([id, c]) => [id, c - (quedo.renglones[id] ?? 0)] as const)
    // Lo que sólo se movió entre sus productos no se perdió.
    let perdido = cambio.reduce((s, [, c]) => s + c, 0)
    const renglones: Record<string, number> = {}
    for (const [id, c] of cambio) {
      const suyo = Math.min(Math.max(0, c), Math.max(0, perdido))
      if (suyo > 0) renglones[id] = suyo
      perdido -= suyo
    }
    if (Object.keys(renglones).length === 0) continue
    const i = todas.findIndex(t => t.id === fila.id)
    if (i >= 0) todas[i] = { ...todas[i], renglones: { ...todas[i].renglones, ...renglones } }
    else todas.push(...taparFila(fila, [], false).map(t => ({ ...t, renglones })))
  }
  return todas
}

export type ResultadoDeRecorte = {
  recortadoPesos: number
  impuestoDevuelto: Prisma.Decimal
  retiradas: Array<{ id: string; name: string; pointsRefunded: number; stampRewardReturned: string | null }>
  benefits?: Array<{
    orderDiscountId: string
    loyaltyRefund: { pointsRefunded: number; customerId: string; transactionId: string } | null
    stampRefund: { rewardId: string; customerId: string; rewardLabel: string } | null
  }>
  /** hz:2eb4740a:D16: sólo una cortesía (`seQuedanEnLaCuenta`): lo que se les quitó a los productos regalados, para reponerlo al quitarla. */
  tapadas: FilaTapada[]
}

/**
 * B2c (P4, P5; founder 1-oct): antes de borrar, anular o regalar renglones, las filas DIRIGIDAS a ellos se recortan por su
 * parte guardada o se retiran — devolviendo puntos, premio (las mismas funciones que el móvil) y la reducción de impuesto
 * (B2b) —, en la transacción y bajo el candado de quien llama. Va ANTES de tocar los renglones: reconocer un espejo viejo
 * necesita leerlos. Un error de base sale tal cual.
 */
export async function recortarDescuentosDeRenglones(
  tx: TxConReintento,
  orderId: string,
  o: {
    renglones: string[]
    venueId: string
    staffId?: string | null
    captureBenefits?: boolean
    /**
     * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
     * Los renglones SIGUEN en la cuenta (una cortesía, no una anulación): una parte separada conserva lo guardado (`recorteDeFila`).
     */
    seQuedanEnLaCuenta?: boolean
  },
): Promise<ResultadoDeRecorte> {
  const resultado: ResultadoDeRecorte = { recortadoPesos: 0, impuestoDevuelto: new Prisma.Decimal(0), retiradas: [], tapadas: [] }
  if (o.captureBenefits) resultado.benefits = []
  if (o.renglones.length === 0) return resultado
  const cambian = await tx.orderItem.findMany({
    where: { orderId, id: { in: o.renglones } },
    select: { id: true, appliedDiscountId: true, isCortesia: true, discountAmount: true },
    take: o.renglones.length,
  })
  const renglonesQueCambian = o.seQuedanEnLaCuenta ? cambian.map(r => ({ ...r, seQueda: true })) : cambian
  // W7 A1, decisión (ii): los renglones y las filas de ANTES del cambio dicen si la cuenta está llena, si un % de ámbito estaba topado y
  // si le queda un renglón que valga algo.
  const vivos = await renglonesParaReparto(tx, orderId)
  const filas = await filasDeLaOrden(tx, orderId)
  // D5 (hz:518a5782): y el lugar que le queda a cada renglón, para saber si el ámbito de un % está lleno aunque la cuenta no.
  const contexto = {
    vivos,
    cuentaLlena: cuentaLlena(vivos, filas),
    ambito: { capacidad: capacidadRestante(vivos, filas), fuera: regaladoPorRenglon(vivos, filas) },
  }
  const decisiones = filas
    .map(fila => ({ fila, recorte: recorteDeFila(fila, renglonesQueCambian, contexto) }))
    .filter(d => d.recorte.accion !== 'NADA')
    .sort((a, b) => (a.fila.id < b.fila.id ? -1 : a.fila.id > b.fila.id ? 1 : 0))
  if (decisiones.length === 0) return resultado
  // hz:3d4be3d8:D3: la fila que se va con su renglón devuelve el uso que ella sumó (`usoContado`, como «Quitar»). Sus `Discount` se toman
  // en una pasada y antes de escribir cualquier fila de la cuenta (el orden de `usoDelDescuento.ts`).
  const conUso = decisiones.filter(d => d.recorte.accion === 'RETIRAR' && d.fila.usoContado)
  await tomarFilas(
    tx,
    o.venueId,
    conUso.flatMap(d => (d.fila.discountId ? [d.fila.discountId] : [])),
  )
  // Import dinámico: los dos módulos importan éste (ciclo).
  const { refundLoyaltyForOrderDiscount } = await import('../mobile/loyalty.mobile.service')
  const { refundStampRewardForOrderDiscount } = await import('../wallet/redeemStampReward.service')
  let recortadoCents = 0
  let impuesto = new Prisma.Decimal(0)
  let orden: { contratoDePrecio: string | null; taxAmount: Prisma.Decimal } | null = null
  let disponible = new Prisma.Decimal(0)
  for (const { fila, recorte } of decisiones) {
    if (recorte.accion === 'NADA') continue
    recortadoCents += recorte.quitaCents
    const guardada = new Prisma.Decimal(fila.taxReduction ?? 0)
    if (recorte.accion === 'RETIRAR') {
      const puntos = await refundLoyaltyForOrderDiscount(tx, o.venueId, fila, o.staffId ?? undefined)
      const premio = await refundStampRewardForOrderDiscount(tx, o.venueId, fila)
      if (o.captureBenefits) resultado.benefits!.push({ orderDiscountId: fila.id, loyaltyRefund: puntos, stampRefund: premio })
      if (o.seQuedanEnLaCuenta && !puntos && !premio) resultado.tapadas.push(...taparFila(fila, o.renglones, false))
      if (fila.usoContado) await devolverUsoDeLaFilaQueSeQuitaEnTx(tx, o.venueId, fila, 'marca')
      await tx.orderDiscount.delete({ where: { id: fila.id } })
      impuesto = impuesto.plus(guardada)
      resultado.retiradas.push({
        id: fila.id,
        name: fila.name,
        pointsRefunded: puntos?.pointsRefunded ?? 0,
        stampRewardReturned: premio?.rewardId ?? null,
      })
      continue
    }
    if (o.seQuedanEnLaCuenta) {
      const premio = await tx.stampReward.findFirst({ where: { orderDiscountId: fila.id, venueId: o.venueId }, select: { id: true } })
      resultado.tapadas.push(...taparFila(fila, o.renglones, !!premio))
    }
    const data: Prisma.OrderDiscountUpdateInput = {
      amount: new Prisma.Decimal(recorte.amountCents).div(100),
      appliedToItemIds: recorte.appliedToItemIds,
      ...(recorte.reparto ? { reparto: comoJson(recorte.reparto) } : {}),
    }
    // Codex r2 N3: se recalcula la fila que PARTICIPA en D16 (su marca), aunque su reducción guardada sea 0. Provisional a
    // propósito (preflight T-3): `disponible` no suma lo que devuelven las retiradas de este mismo bucle; la
    // `sincronizarRepartos` que todo llamador corre después recalcula cada fila marcada partiendo de lo guardado aquí.
    if (recorte.reparto?.reduceImpuesto === true) {
      if (!orden) {
        orden = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { contratoDePrecio: true, taxAmount: true } })
        disponible = new Prisma.Decimal(orden.taxAmount)
      }
      if (orden.contratoDePrecio === 'IVA_APARTE') {
        disponible = disponible.plus(guardada)
        // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
        // Con su IVA guardado por renglón, se queda exactamente lo de los renglones que siguen (nunca se recalcula).
        const porRenglon = recorte.reparto.reduccionPorRenglon
        const nueva = porRenglon
          ? Math.min(
              Object.values(porRenglon).reduce((s, c) => s + c, 0),
              Math.max(0, disponible.times(100).round().toNumber()),
            ) / 100
          : reduccionDeImpuestoCobrado(orden.contratoDePrecio, recorte.reparto.renglones, vivos, disponible)
        disponible = disponible.minus(nueva)
        data.taxReduction = nueva
        impuesto = impuesto.plus(guardada).minus(nueva)
      }
    }
    await tx.orderDiscount.update({ where: { id: fila.id }, data })
  }
  if (!impuesto.isZero()) await tx.order.update({ where: { id: orderId }, data: { taxAmount: { increment: impuesto } } })
  return { ...resultado, recortadoPesos: recortadoCents / 100, impuestoDevuelto: impuesto }
}
