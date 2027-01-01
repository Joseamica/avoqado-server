/**
 * Juntar las fichas de cliente del MISMO cliente que un negocio tenía repartidas (hz:95925cb6:D13).
 *
 * Promesa, reglas y mapa de entradas en el workspace: docs/audit/2026-12-17-juntar-fichas-de-clientes/promesa.md. En corto: queda una
 * ficha con la suma de puntos, sellos, visitas y gastado, y con todo lo que colgaba de las otras; las otras quedan dadas de baja, sin
 * contacto ni cuenta y apuntando a la que queda (`juntadaConId`). Todo o nada por grupo. Si algo no cuadra o el programa no lo sabe
 * mover, el grupo no se toca y lo dice (`frenos`). Correrlo otra vez no junta dos veces: sólo pasa lo que haya llegado después a una
 * ficha ya juntada (barrido).
 *
 * Lo corre `scripts/juntar-fichas-dobles.ts` (B, una sola vez). El botón del panel (A), si algún día se pide, llama a lo mismo.
 */
import { Prisma, type Customer } from '@prisma/client'
import logger from '@/config/logger'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { phonesMatch } from '@/utils/phone'
import { NO_ES_CITA_YA_PAGADA } from '@/services/reservation/loYaPagadoDeLaReserva'
import { NO_ESTA_EN_CURSO } from '@/services/shared/cuentaDeEncargo'
import { pasarSellosAOtraFichaEnTx } from '@/services/wallet/stampLedger.service'
import { encolarAvisoDeTarjetaEnTx } from '@/services/wallet/walletPassOutbox.service'
import { notifyCustomerPassUpdated } from '@/services/wallet/notifyPassUpdated.service'

export interface GrupoAJuntar {
  venueId: string
  quedaId: string
  seVanIds: string[]
}

export interface FrenoDeJunta {
  fichaId: string
  motivo: string
}

export interface ResumenDeJunta {
  quedaId: string
  /** Las fichas de este grupo que ya estaban juntadas con la que queda: sólo se pasa lo que llegó después. */
  barridas: string[]
  /** Filas pasadas a la que queda, por tabla, más los sellos movidos. */
  movidos: Record<string, number>
  puntosQueQuedan: number
  /** true si no había nada que pasar (todas ya juntadas y nada nuevo). */
  nada: boolean
}

export type ResultadoDeJunta = { juntadas: true; resumen: ResumenDeJunta } | { juntadas: false; frenos: FrenoDeJunta[] }

/** Lo que cuelga de una ficha y se PASA a la que queda, por (tabla, campo). La tarjeta de sellos va aparte (libro de sellos). */
export const SE_MUEVEN: ReadonlyArray<{ modelo: Prisma.ModelName; campo: string }> = [
  { modelo: 'Order', campo: 'customerId' },
  { modelo: 'OrderCustomer', campo: 'customerId' },
  { modelo: 'CustomerOrderMetric', campo: 'customerId' },
  { modelo: 'LoyaltyTransaction', campo: 'customerId' },
  { modelo: 'Reservation', campo: 'customerId' },
  { modelo: 'CreditPackPurchase', campo: 'customerId' },
  { modelo: 'CreditTransaction', campo: 'customerId' },
  { modelo: 'WalletPass', campo: 'customerId' },
  // Sin llave foránea: las solicitudes de cobro ya cerradas (las que siguen en vuelo frenan abajo) y los avisos del pase.
  { modelo: 'TerminalPaymentRequest', campo: 'customerId' },
  { modelo: 'WalletPassOutbox', campo: 'customerId' },
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // La beneficiaria de un descuento separado: su uso del tope por clienta sigue a su ficha, como sus ventas.
  { modelo: 'OrderDiscount', campo: 'beneficiarioCustomerId' },
  { modelo: 'WorkOrder', campo: 'customerId' },
]

/** Lo que NO tiene llave foránea a la ficha pero guarda su id: si hay algo, el grupo no se toca (medido en 0 el 18-dic-2026). */
export const SUELTAS_QUE_FRENAN: ReadonlyArray<{ modelo: Prisma.ModelName; campo: string }> = [
  { modelo: 'BillingObligationConflict', campo: 'customerId' },
  { modelo: 'CheckoutSession', campo: 'attributedCustomerId' },
  { modelo: 'CreditPackLineTitular', campo: 'customerId' },
  { modelo: 'Estimate', campo: 'customerId' },
  { modelo: 'KioskCheckInChallenge', campo: 'customerId' },
  { modelo: 'OnlineOrderGuardado', campo: 'customerId' },
]

/** La tarjeta de sellos la mueve el libro de sellos; no es «algo que no se sabe mover». */
const LA_MUEVE_EL_LIBRO: ReadonlySet<string> = new Set(['StampCard'])

/**
 * Toda tabla con llave foránea a `Customer` que no esté en `SE_MUEVEN` FRENA: si la ficha que se va tiene algo ahí, el grupo no se
 * toca. Sale del esquema, así que una tabla nueva frena sola hasta que alguien decida cómo se mueve.
 */
export function tablasQueFrenan(): Array<{ modelo: Prisma.ModelName; campo: string }> {
  const mueve = new Set(SE_MUEVEN.map(t => `${t.modelo}.${t.campo}`))
  const conLlave: Array<{ modelo: Prisma.ModelName; campo: string }> = []
  for (const m of Prisma.dmmf.datamodel.models) {
    for (const f of m.fields) {
      if (f.kind !== 'object' || f.type !== 'Customer' || !f.relationFromFields?.length) continue
      for (const campo of f.relationFromFields) {
        if (!mueve.has(`${m.name}.${campo}`) && !LA_MUEVE_EL_LIBRO.has(m.name)) conLlave.push({ modelo: m.name as Prisma.ModelName, campo })
      }
    }
  }
  return [...conLlave, ...SUELTAS_QUE_FRENAN]
}

const delegado = (tx: Prisma.TransactionClient, modelo: string) =>
  (tx as unknown as Record<string, { count: (a: unknown) => Promise<number>; updateMany: (a: unknown) => Promise<{ count: number }> }>)[
    modelo.charAt(0).toLowerCase() + modelo.slice(1)
  ]

const EN_VUELO = ['PENDING', 'SENT', 'CANCEL_REQUESTED', 'UNKNOWN'] as const

type Ficha = Customer
interface Revision {
  frenos: FrenoDeJunta[]
  queda?: Ficha
  seVan: Array<{ ficha: Ficha; barrido: boolean }>
}

const nombreDe = (c: Pick<Ficha, 'firstName' | 'lastName'>) => [c.firstName, c.lastName].filter(Boolean).join(' ').trim()
const mismo = (a?: string | null, b?: string | null) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()

/** Lee y revisa el grupo dentro de la transacción (con los candados ya tomados, si va a escribir). No escribe nada. */
async function revisarEnTx(tx: Prisma.TransactionClient, g: GrupoAJuntar): Promise<Revision> {
  const frenos: FrenoDeJunta[] = []
  const freno = (fichaId: string, motivo: string) => frenos.push({ fichaId, motivo })
  const ids = [g.quedaId, ...g.seVanIds]
  if (g.seVanIds.length === 0 || new Set(ids).size !== ids.length) {
    freno(g.quedaId, 'el grupo debe traer una ficha que queda y otras distintas que se van')
    return { frenos, seVan: [] }
  }
  // La contraseña se pide por su nombre (el omit global la esconde, hz:60d1595d:D1): sin ella se perdería al juntar.
  const fichas = await tx.customer.findMany({ where: { id: { in: ids } }, take: ids.length, omit: { password: false } })
  const porId = new Map(fichas.map(f => [f.id, f]))
  for (const id of ids) {
    const f = porId.get(id)
    if (!f) freno(id, 'la ficha no existe')
    else if (f.venueId !== g.venueId) freno(id, 'la ficha es de otro negocio')
  }
  if (frenos.length) return { frenos, seVan: [] }

  const queda = porId.get(g.quedaId)!
  if (!queda.active || queda.juntadaConId) freno(queda.id, 'la ficha que queda está dada de baja o juntada con otra')

  const seVan: Revision['seVan'] = []
  for (const id of g.seVanIds) {
    const s = porId.get(id)!
    const barrido = s.juntadaConId === queda.id
    if (!barrido && (!s.active || s.juntadaConId)) {
      freno(s.id, 'la ficha que se va ya estaba dada de baja (o juntada con otra)')
      continue
    }
    seVan.push({ ficha: s, barrido })
    if (barrido) continue
    // La primera vez: que de verdad sea la misma persona y que nada de lo suyo choque.
    if (!phonesMatch(queda.phone, s.phone)) freno(s.id, 'ya no comparten el mismo teléfono')
    if (queda.marketingConsent !== s.marketingConsent) freno(s.id, 'una aceptó recibir marketing y la otra no')
    if (queda.approvalStatus !== 'APPROVED' || s.approvalStatus !== 'APPROVED') freno(s.id, 'alguna no está aprobada')
    if (s.customerGroupId || s.referralCode || s.referredByCustomerId) freno(s.id, 'tiene grupo o código de referido')
    if (queda.consumerId && s.consumerId && queda.consumerId !== s.consumerId) freno(s.id, 'las dos tienen cuenta de la app, distintas')
    if (queda.password && s.password) freno(s.id, 'las dos tienen contraseña de cuenta')
    if (queda.providerId && s.providerId && queda.providerId !== s.providerId) freno(s.id, 'las dos entran con un proveedor distinto')
    const tieneCuenta = Boolean(s.password || s.providerId || s.consumerId || s.accountActivatedAt)
    // La entrada con contraseña compara el correo tal cual: con otras mayúsculas ya no entraría (Codex r1, hz:60d1595d:D1).
    if (tieneCuenta && s.email && queda.email && s.email !== queda.email)
      freno(s.id, 'su cuenta entra con un correo que no pasa a la que queda')
  }

  // Puntos: el saldo debe ser su libro. En un barrido se cuadran JUNTAS la que queda y las ya juntadas: lo tardío llega al libro de
  // la que quedó (lo cambia la base al guardar) y, si un escritor viejo sumó el contador en la que se fue, aquí se pasa.
  const barridas = seVan.filter(x => x.barrido).map(x => x.ficha)
  const sumaDeLibros = async (ids: string[]) =>
    (await tx.loyaltyTransaction.aggregate({ where: { customerId: { in: ids } }, _sum: { points: true } }))._sum.points ?? 0
  for (const f of [...(barridas.length ? [] : [queda]), ...seVan.filter(x => !x.barrido).map(x => x.ficha)])
    if ((await sumaDeLibros([f.id])) !== f.loyaltyPoints) freno(f.id, 'sus puntos no cuadran con su libro de puntos')
  if (barridas.length) {
    const fichasDelBarrido = [queda, ...barridas]
    const saldos = fichasDelBarrido.reduce((n, f) => n + f.loyaltyPoints, 0)
    if ((await sumaDeLibros(fichasDelBarrido.map(f => f.id))) !== saldos) freno(queda.id, 'sus puntos no cuadran con su libro de puntos')
  }

  for (const f of [queda, ...seVan.map(x => x.ficha)]) {
    const esLaQueQueda = f.id === queda.id
    // Sólo movimientos de ganar (el vencimiento por inactividad lee las fechas). En un barrido no se pasa ningún movimiento viejo (lo
    // tardío ya lo guardó la base en la que queda), así que un vencimiento de la que queda no frena.
    const soloBarrido = seVan.every(x => x.barrido)
    if (!(esLaQueQueda && soloBarrido)) {
      const otros = await tx.loyaltyTransaction.count({
        where: { customerId: f.id, type: esLaQueQueda ? 'EXPIRE' : { not: 'EARN' } },
      })
      if (otros > 0) freno(f.id, esLaQueQueda ? 'tiene puntos vencidos' : 'tiene movimientos de puntos que no son de ganar')
    }
    // Codex r3 #3: una venta suya con la lealtad pendiente la terminaría el reconciliador con el id que leyó antes de juntar. Se junta
    // cuando ya no hay ninguna (el reconciliador las cierra en minutos).
    if (!esLaQueQueda && !seVan.find(x => x.ficha.id === f.id)?.barrido) {
      const pendientes = await tx.order.count({
        where: {
          venueId: g.venueId,
          loyaltyEligibleAt: { not: null },
          loyaltyProcessedAt: null,
          OR: [{ customerId: f.id }, { orderCustomers: { some: { customerId: f.id } } }],
        },
      })
      if (pendientes > 0) freno(f.id, 'tiene ventas con sus puntos o sellos todavía por dar')
      // hz:95925cb6:D13 (dirección 1, parada 2): una cuenta abierta se cobraría con la lectura de antes de juntar, y la reversa de una
      // devolución en curso decide con la ficha que leyó. Se junta cuando se cobre, se cancele o la reversa termine.
      // La de un encargo en curso no frena: tardaría semanas, y pasa con él a la ficha que queda.
      const deLaFicha = { OR: [{ customerId: f.id }, { orderCustomers: { some: { customerId: f.id } } }] }
      const abiertas = await tx.order.count({
        where: {
          venueId: g.venueId,
          status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
          ...deLaFicha,
          AND: [NO_ES_CITA_YA_PAGADA, NO_ESTA_EN_CURSO],
        },
      })
      const devoluciones = await tx.paymentEffect.count({
        where: { venueId: g.venueId, kind: 'LOYALTY_POINTS_REVERSAL', status: { not: 'DONE' }, order: deLaFicha },
      })
      if (abiertas > 0) freno(f.id, 'tiene una cuenta abierta')
      if (devoluciones > 0) freno(f.id, 'tiene una devolución con sus puntos todavía por quitar')
    }
    // Sellos: cada tarjeta igual a su libro.
    const tarjetas = await tx.stampCard.findMany({
      where: { venueId: g.venueId, customerId: f.id },
      select: { id: true, stampsEarned: true },
      take: 20,
    })
    for (const t of tarjetas) {
      const suma = await tx.stampEvent.aggregate({ where: { stampCardId: t.id }, _sum: { quantity: true } })
      if ((suma._sum.quantity ?? 0) !== t.stampsEarned) freno(f.id, 'sus sellos no cuadran con su libro de sellos')
    }
  }

  const tarjetasDeQueda = await tx.stampCard.findMany({
    where: { venueId: g.venueId, customerId: queda.id },
    select: { id: true, stampsEarned: true, stampsRequired: true, completedAt: true },
    take: 2,
  })
  let sellosQueLlegan = 0
  for (const { ficha: s } of seVan) {
    const suyas = await tx.stampCard.findMany({
      where: { venueId: g.venueId, customerId: s.id },
      select: { id: true, stampsEarned: true, stampsRequired: true, completedAt: true, _count: { select: { rewards: true } } },
      take: 2,
    })
    if (suyas.length === 0) continue
    const [t] = suyas
    if (suyas.length > 1 || t.completedAt || t._count.rewards > 0) {
      freno(s.id, 'su tarjeta de sellos está llena, tiene premio o hay más de una')
      continue
    }
    sellosQueLlegan += t.stampsEarned
    if (tarjetasDeQueda.length === 0) continue
    const [d] = tarjetasDeQueda
    if (tarjetasDeQueda.length > 1 || d.completedAt || d.stampsRequired !== t.stampsRequired)
      freno(s.id, 'la tarjeta de sellos de la que queda está llena, tiene otra meta o hay más de una')
    else if (d.stampsEarned + sellosQueLlegan >= d.stampsRequired)
      freno(s.id, 'juntos llegan a la meta de sellos (daría un premio que nadie decidió)')
  }
  // Dos tarjetas de las que se van y ninguna en la que queda: la segunda no tendría a dónde llegar sin chocar de ciclo.
  if (tarjetasDeQueda.length === 0) {
    const conTarjeta = await tx.stampCard.count({ where: { venueId: g.venueId, customerId: { in: seVan.map(x => x.ficha.id) } } })
    if (conTarjeta > 1) freno(queda.id, 'más de una de las que se van tiene tarjeta de sellos y la que queda no')
  }

  for (const { ficha: s } of seVan) {
    for (const t of tablasQueFrenan()) {
      const n = await delegado(tx, t.modelo).count({ where: { [t.campo]: s.id } })
      if (n > 0) freno(s.id, `tiene ${n} en ${t.modelo} (${t.campo}), que el programa no sabe mover`)
    }
    const enVuelo = await tx.terminalPaymentRequest.count({ where: { customerId: s.id, status: { in: [...EN_VUELO] } } })
    if (enVuelo > 0) freno(s.id, 'tiene un cobro a terminal en curso')
    // La misma venta en las dos fichas: moverla chocaría (o contaría dos veces los puntos).
    const [{ n: compartidas }] = await tx.$queryRaw<Array<{ n: number }>>`
      WITH a AS (
        SELECT "id" AS o FROM "Order" WHERE "customerId" = ${queda.id}
        UNION SELECT "orderId" FROM "OrderCustomer" WHERE "customerId" = ${queda.id}
        UNION SELECT "orderId" FROM "CustomerOrderMetric" WHERE "customerId" = ${queda.id}
        UNION SELECT "orderId" FROM "LoyaltyTransaction" WHERE "customerId" = ${queda.id} AND "orderId" IS NOT NULL
      ), b AS (
        SELECT "id" AS o FROM "Order" WHERE "customerId" = ${s.id}
        UNION SELECT "orderId" FROM "OrderCustomer" WHERE "customerId" = ${s.id}
        UNION SELECT "orderId" FROM "CustomerOrderMetric" WHERE "customerId" = ${s.id}
        UNION SELECT "orderId" FROM "LoyaltyTransaction" WHERE "customerId" = ${s.id} AND "orderId" IS NOT NULL
      )
      SELECT count(*)::int AS n FROM a JOIN b USING (o)`
    if (compartidas > 0) freno(s.id, 'la misma venta está en las dos fichas')
    // Otra ficha ya apunta a ésta: juntarla haría una cadena y lo tardío de aquélla quedaría fuera del barrido.
    if (await tx.customer.count({ where: { juntadaConId: s.id } })) freno(s.id, 'otra ficha ya está juntada con ésta')
  }
  return { frenos, queda, seVan }
}

/** Foto de auditoría de la ficha que se va, con los campos permitidos: nunca la contraseña ni la llave del proveedor (r2 #9). */
function fotoDeAuditoria(c: Ficha) {
  const { password, providerId, ...resto } = c
  return { ...JSON.parse(JSON.stringify(resto)), teniaContrasena: Boolean(password), teniaProveedor: Boolean(providerId) }
}

/** ¿Llegó algo a estas fichas ya juntadas desde la última vez? Contadores, algo que se mueve o una tarjeta de sellos. */
async function hayAlgoQuePasar(tx: Prisma.TransactionClient, venueId: string, ids: string[]): Promise<boolean> {
  const conContadores = await tx.customer.count({
    where: { id: { in: ids }, OR: [{ loyaltyPoints: { not: 0 } }, { totalVisits: { not: 0 } }, { totalSpent: { not: 0 } }] },
  })
  if (conContadores > 0) return true
  if (await tx.stampCard.count({ where: { venueId, customerId: { in: ids } } })) return true
  for (const t of SE_MUEVEN) if (await delegado(tx, t.modelo).count({ where: { [t.campo]: { in: ids } } })) return true
  return false
}

/** Aplica el grupo ya revisado (sin frenos). Dentro de los candados de todas sus fichas. */
async function aplicarEnTx(
  tx: TxConReintento,
  g: GrupoAJuntar,
  rev: Required<Pick<Revision, 'queda'>> & Revision,
  o: { motivo: string; actorStaffId?: string },
): Promise<ResumenDeJunta> {
  const { queda } = rev
  const barridas = rev.seVan.filter(x => x.barrido).map(x => x.ficha.id)
  // Repetirlo sobre un grupo ya juntado y sin nada nuevo no escribe NADA (ni la fecha de cambio de las fichas).
  if (barridas.length === rev.seVan.length && !(await hayAlgoQuePasar(tx, g.venueId, barridas)))
    return { quedaId: queda.id, barridas, movidos: {}, puntosQueQuedan: queda.loyaltyPoints, nada: true }
  const movidos: Record<string, number> = {}
  let hubo = false
  const ahora = new Date()
  const notas: string[] = queda.notes ? [queda.notes] : []
  const tambien: string[] = []
  const relleno: Prisma.CustomerUncheckedUpdateInput = {}
  const etiquetas = new Set(queda.tags)
  let visitas = queda.totalVisits
  let gastado = new Prisma.Decimal(queda.totalSpent)
  let pesoDelPromedio = new Prisma.Decimal(queda.averageOrderValue).mul(queda.totalVisits)
  let primera = queda.firstVisitAt
  let ultima = queda.lastVisitAt
  let puntos = queda.loyaltyPoints

  for (const { ficha: s, barrido } of rev.seVan) {
    for (const t of SE_MUEVEN) {
      const { count } = await delegado(tx, t.modelo).updateMany({ where: { [t.campo]: s.id }, data: { [t.campo]: queda.id } })
      if (count) {
        movidos[t.modelo] = (movidos[t.modelo] ?? 0) + count
        hubo = true
      }
    }
    const { movidos: sellos } = await pasarSellosAOtraFichaEnTx(tx, { venueId: g.venueId, deId: s.id, aId: queda.id })
    if (sellos) {
      movidos.sellos = (movidos.sellos ?? 0) + sellos
      hubo = true
    }
    if (s.loyaltyPoints || s.totalVisits || !new Prisma.Decimal(s.totalSpent).isZero()) hubo = true

    puntos += s.loyaltyPoints
    visitas += s.totalVisits
    gastado = gastado.add(s.totalSpent)
    pesoDelPromedio = pesoDelPromedio.add(new Prisma.Decimal(s.averageOrderValue).mul(s.totalVisits))
    if (s.firstVisitAt && (!primera || s.firstVisitAt < primera)) primera = s.firstVisitAt
    if (s.lastVisitAt && (!ultima || s.lastVisitAt > ultima)) ultima = s.lastVisitAt

    if (!barrido) {
      // Lo vacío de la que queda se llena con la otra; lo distinto que se pierde va a las notas.
      const nombre = nombreDe(s)
      if (nombre) {
        if (!nombreDe(queda) && relleno.firstName === undefined) Object.assign(relleno, { firstName: s.firstName, lastName: s.lastName })
        else if (!mismo(nombre, nombreDe(queda))) tambien.push(nombre)
      }
      if (s.email) {
        if (!queda.email && relleno.email === undefined) relleno.email = s.email
        else if (!mismo(s.email, queda.email)) tambien.push(s.email)
      }
      if (!queda.birthDate && s.birthDate && relleno.birthDate === undefined) relleno.birthDate = s.birthDate
      if (!queda.gender && s.gender && relleno.gender === undefined) relleno.gender = s.gender
      if (!queda.consumerId && s.consumerId && relleno.consumerId === undefined) relleno.consumerId = s.consumerId
      if (!queda.password && s.password && relleno.password === undefined)
        Object.assign(relleno, { password: s.password, provider: s.provider, providerId: s.providerId })
      else if (!queda.providerId && s.providerId && relleno.providerId === undefined)
        Object.assign(relleno, { provider: s.provider, providerId: s.providerId })
      if (!queda.accountActivatedAt && s.accountActivatedAt && relleno.accountActivatedAt === undefined)
        relleno.accountActivatedAt = s.accountActivatedAt
      if (s.notes) notas.push(s.notes)
      s.tags.forEach(t => etiquetas.add(t))
    }

    // La que se va: suelta contacto y cuenta ANTES de que la que queda tome su correo (único por negocio).
    await tx.customer.update({
      where: { id: s.id },
      data: {
        loyaltyPoints: 0,
        totalVisits: 0,
        totalSpent: 0,
        averageOrderValue: 0,
        ...(barrido
          ? {}
          : {
              active: false,
              juntadaConId: queda.id,
              phone: null,
              email: null,
              consumerId: null,
              password: null,
              provider: 'EMAIL',
              providerId: null,
              accountActivatedAt: null,
              versionDeSesion: { increment: 1 },
              notes: [s.notes, `Se juntó con ${queda.id} el ${ahora.toISOString().slice(0, 10)}.`].filter(Boolean).join('\n'),
            }),
      },
    })
  }

  if (tambien.length) notas.push(`También aparecía como: ${[...new Set(tambien)].join(', ')}.`)
  await tx.customer.update({
    where: { id: queda.id },
    data: {
      ...relleno,
      loyaltyPoints: puntos,
      totalVisits: visitas,
      totalSpent: gastado,
      // El promedio de cada una pesado por sus visitas: el gastado incluye paquetes que no cuentan visita (Codex r1 #7).
      averageOrderValue: visitas > 0 ? pesoDelPromedio.div(visitas).toDecimalPlaces(2) : queda.averageOrderValue,
      firstVisitAt: primera,
      lastVisitAt: ultima,
      notes: notas.length ? notas.join('\n') : null,
      tags: [...etiquetas],
    },
  })

  const nada = !hubo && barridas.length === rev.seVan.length
  if (!nada) {
    await encolarAvisoDeTarjetaEnTx(tx, { venueId: g.venueId, customerId: queda.id, motivo: 'AJUSTE' })
    await tx.activityLog.create({
      data: {
        action: barridas.length === rev.seVan.length ? 'CUSTOMERS_MERGE_SWEPT' : 'CUSTOMERS_MERGED',
        entity: 'Customer',
        entityId: queda.id,
        venueId: g.venueId,
        staffId: o.actorStaffId ?? null,
        data: {
          motivo: o.motivo,
          quedaId: queda.id,
          seVan: rev.seVan.map(x => ({ barrido: x.barrido, foto: fotoDeAuditoria(x.ficha) })),
          movidos,
        },
      },
    })
  }
  return { quedaId: queda.id, barridas, movidos, puntosQueQuedan: puntos, nada }
}

/** Candado (negocio, cliente) de todas las fichas del grupo y su fila, siempre en orden de id (el de `grantStamp` y la devolución). */
async function tomarCandadosEnTx(tx: TxConReintento, g: GrupoAJuntar) {
  const ids = [...new Set([g.quedaId, ...g.seVanIds])].sort()
  for (const id of ids) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${g.venueId}), hashtext(${id}))`
  await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`
}

/** «Sólo ver»: qué haría con el grupo, en una transacción de sólo lectura. No toma candados ni escribe. */
export async function planearJunta(g: GrupoAJuntar): Promise<{ frenos: FrenoDeJunta[]; resumen?: { barrido: boolean; seVan: string[] } }> {
  return withDeadlockRetry(
    async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      const rev = await revisarEnTx(tx, g)
      if (rev.frenos.length) return { frenos: rev.frenos }
      return { frenos: [], resumen: { barrido: rev.seVan.some(x => x.barrido), seVan: rev.seVan.map(x => x.ficha.id) } }
    },
    { etiqueta: 'planearJunta', timeout: 60_000, maxWait: 10_000 },
  )
}

/** Junta (o barre) un grupo. Todo o nada; con frenos no escribe nada. */
export async function juntarFichas(g: GrupoAJuntar, o: { motivo: string; actorStaffId?: string }): Promise<ResultadoDeJunta> {
  const r = await withDeadlockRetry(
    async (tx): Promise<ResultadoDeJunta> => {
      await tomarCandadosEnTx(tx, g)
      const rev = await revisarEnTx(tx, g)
      if (rev.frenos.length || !rev.queda) return { juntadas: false, frenos: rev.frenos }
      return { juntadas: true, resumen: await aplicarEnTx(tx, g, { ...rev, queda: rev.queda }, o) }
    },
    { etiqueta: 'juntarFichas', timeout: 60_000, maxWait: 10_000 },
  )
  if (r.juntadas && !r.resumen.nada) {
    // El aviso durable ya quedó encolado en la transacción; esto sólo lo adelanta.
    await notifyCustomerPassUpdated(g.venueId, g.quedaId).catch(error =>
      logger.warn('Juntar fichas: el aviso inmediato al pase falló; lo manda la bandeja', { venueId: g.venueId, error }),
    )
  }
  return r
}
