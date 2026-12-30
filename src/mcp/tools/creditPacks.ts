import { randomUUID } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { clientesQueCoinciden, nombreVisible } from '../contactoOculto'
import { noSePuede, text } from '../respond'
import { getCreditPacks, getCustomerPurchases, redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import { buildCreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { auditMcpWrite, mcpProvenance } from '../audit'
import { CreditPurchaseStatus, Prisma } from '@prisma/client'
import AppError from '@/errors/AppError'
import { cambiarVencimiento, juzgarVencimiento } from '@/services/credits/cambiarVencimiento'
import {
  type Banderas,
  CLASE_CON_BANDERAS,
  OTRAS_CLASES,
  OTRAS_NOMBRES,
  clasesCompradas,
  clasesDe,
  conNombreJunto,
  conTodasSusClases,
  enLista,
  enOrden,
  otrasClases,
} from '@/services/credits/coberturaDelSaldo'
import { palabrasDelPaquete, tiposDe, type Tipo } from '@/services/credits/palabrasDelPaquete'
import { usosVivos, vencimientoDesde } from '@/services/credits/vigenciaDesdePrimeraClase'
import { ultimoMovimiento, yaMovido } from '@/services/credits/llaveDelMovimiento'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { aceptaPaquetes, clasesQueNoAceptanPaquetes } from '@/services/credits/paqueteVendible'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { cayoEnOtro, siSeRepite } from '../loQueSeVio'

// Credit packs ("paquete de 10 clases / 10 masajes" — buy N, redeem over time): core to the
// appointment-services ICP. Gated by creditPacks:read (mirrors the dashboard route). Money PESOS.
const num = (v: unknown): number | null => (v == null ? null : Number(v))

// hz:cf6cbc51:D5: lo que sirve para VARIAS clases con un solo total dice cuáles, al final; lo de una sola sale como siempre.
const sirvePara = (clases?: { name: string }[]) => (clases ? { goodFor: enOrden(clases.map(c => c.name)) } : {})

// D679 · paquete Ilimitado: por dentro es un saldo de 99,999. Tanda certificada (Codex código r1 #8): ningún campo que ya existía
// cambia de tipo —`credits`, `remaining`, `original` y `after` siguen siendo números—; lo nuevo va en campos que se agregan
// (`unlimited: true`, `display: 'Ilimitado…'`, `used`), que le dicen al modelo que ese número no es un saldo. Normales, igual.
const renglonDelPaquete = (it: {
  product?: { name?: string } | null
  quantity: number
  unlimited?: boolean
  covers?: ({ name: string } & Partial<Banderas>)[]
}) => {
  // Las que HOY aceptan paquetes, como en el nombre junto. Si ninguna, todas: que no se vende ya lo dice `notSellableBecause`.
  const hoy = it.covers?.filter(c => aceptaPaquetes(c as Banderas))
  return {
    product: it.product?.name ?? null,
    credits: it.quantity,
    ...(it.unlimited ? { unlimited: true, display: 'Ilimitado' } : {}),
    ...sirvePara(hoy?.length ? hoy : it.covers),
  }
}
const fechaDelNegocio = (d: Date, tz: string) => formatInTimeZone(d, tz, "d 'de' MMMM 'de' yyyy", { locale: es })
// hz:05efe1a4:D2: «primera clase», «primera cita» o las dos, según lo que traiga el paquete.
const primeraDe = (renglones: Parameters<typeof tiposDe>[0]) => `primera ${palabrasDelPaquete(tiposDe(renglones)).reserva}`
const dias = (n: number) => `${n} ${n === 1 ? 'día' : 'días'}`
const creditos = (n: number) => `${n} ${n === 1 ? 'crédito' : 'créditos'}`
/** Lo que trae (o le queda de) un paquete, en palabras: «5 créditos de Yin y uso ilimitado de Barre». */
const loQueTrae = (renglones: { cuantos: number; unlimited?: boolean; product?: { name?: string } | null }[]) =>
  enLista(renglones.map(r => `${r.unlimited ? 'uso ilimitado' : creditos(r.cuantos)} de ${r.product?.name ?? '(servicio)'}`))
const zonaDe = async (venueId: string) =>
  (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'

/** Un canje ya hecho, como lo cuenta el asistente: igual la primera vez que al repetir la confirmación. El saldo es el de ahora. */
async function canjeHecho(where: Prisma.CreditTransactionWhereUniqueInput) {
  const tx = await prisma.creditTransaction.findUnique({
    where,
    select: {
      id: true,
      quantity: true,
      customer: { select: { firstName: true, lastName: true } },
      creditItemBalance: { select: { remainingQuantity: true, unlimited: true, product: { select: { name: true } }, ...OTRAS_NOMBRES } },
      creditPackPurchase: {
        select: { status: true, venueId: true, expiresAt: true, daysFromFirstClass: true, creditPack: { select: { name: true } } },
      },
    },
  })
  if (!tx) return null
  const { venueId, expiresAt, daysFromFirstClass } = tx.creditPackPurchase
  const { remainingQuantity, unlimited, product } = conNombreJunto(tx.creditItemBalance)
  const leQueda = unlimited
    ? 'Su paquete es ilimitado.'
    : tx.creditPackPurchase.status === CreditPurchaseStatus.EXHAUSTED
      ? 'El paquete ya se acabó.'
      : `De ${product?.name ?? 'ese servicio'} le ${remainingQuantity === 1 ? 'queda' : 'quedan'} ${remainingQuantity} en ese paquete.`
  // Su vigencia cuenta desde el primer uso, y éste pudo ponerla o adelantarla (Codex existencias r1 H9).
  const quedan =
    daysFromFirstClass != null && expiresAt ? `${leQueda} Vence el ${fechaDelNegocio(expiresAt, await zonaDe(venueId))}.` : leQueda
  const hecho = {
    customer: `${tx.customer.firstName ?? ''} ${tx.customer.lastName ?? ''}`.trim() || '(sin nombre)',
    product: product?.name ?? '(servicio)',
    pack: tx.creditPackPurchase.creditPack?.name ?? '(paquete)',
    quantity: -tx.quantity,
    remaining: remainingQuantity,
    ...(unlimited ? { unlimited: true } : {}),
    expiresAt: expiresAt?.toISOString() ?? null,
    transactionId: tx.id,
  }
  return { hecho, quedan }
}

/** Lo que se vende, como lo guarda la venta del carrito. Lanza si no se puede armar (p. ej. Ilimitado sin vigencia): sin foto no se vende. */
function fotoDelPaquete(pack: Omit<Parameters<typeof buildCreditPackSnapshot>[0], 'items'> & { items: PaqueteLeido[] }) {
  const items = pack.items.map(i => ({
    productId: i.product.id,
    quantity: i.quantity,
    unlimited: i.unlimited,
    alsoProductIds: otrasClases(i),
  }))
  return buildCreditPackSnapshot({ ...pack, items: items.sort((a, b) => a.productId.localeCompare(b.productId)) })
}
type PaqueteLeido = { product: { id: string }; quantity: number; unlimited: boolean; alsoCovers: { productId: string }[] }

export function registerCreditPackTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'list_credit_packs',
    'Prepaid credit packs / bundles (paquetes) a venue you can access sells — e.g. "Paquete 10 clases", "5 masajes": each with its name, price (pesos), what it INCLUDES (each product/service + how many credits, e.g. 10 classes), whether active, which included classes/services currently block selling it (notSellableBecause: deleted or not accepting packs), and how many have been SOLD. A pack may be good for several classes with ONE shared total: `goodFor` lists them and `credits` is that total, not one per class. Answers "¿qué paquetes vendo? ¿cuánto cuesta el de 10 clases? ¿qué incluye?". Pass venueId. Requires creditPacks:read. For one customer\'s remaining balance use customer_credit_balance.',
    {
      venueId: z.string().describe('Venue whose credit packs to list (must be in your scope)'),
      includeInactive: z.boolean().optional().describe('Also include inactive packs (default: all packs are returned)'),
    },
    async ({ venueId, includeInactive }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('creditPacks:read', venueId) // mirrors the dashboard route gate
      const packs = await getCreditPacks(venueId)
      const rows = includeInactive ? packs : packs.filter(p => p.active)
      return text({
        venueId,
        count: rows.length,
        creditPacks: rows.map(p => ({
          id: p.id,
          name: p.name,
          description: p.description,
          price: num(p.price), // pesos
          currency: p.currency,
          validityDays: p.validityDays ?? null,
          // hz:79185340:D6: con el interruptor, los días corren desde su primera clase reservada, no desde la compra.
          validityStartsOnFirstClass: p.validityStartsOnFirstClass === true,
          active: p.active,
          // hz:3a184f5b:D5: «a la venta» pero sin venderse porque una de sus clases no acepta paquetes.
          notSellableBecause: clasesQueNoAceptanPaquetes(p.items),
          sold: p._count.purchases,
          badge: p.badgeText ? { text: p.badgeText, icon: p.badgeIcon ?? null } : null,
          includes: p.items.map(renglonDelPaquete),
        })),
      })
    },
  )

  server.tool(
    'customer_credit_balance',
    'A customer\'s remaining prepaid CREDITS / pack balance in a venue you can access — answers "¿cuántas clases/sesiones le quedan a Juan de su paquete?". Find them by name/email/phone; returns each pack they bought with its status (active/exhausted/expired/refunded), purchase + expiry dates, amount paid (pesos), and per item how many credits REMAIN vs the original. A pack may be good for several classes with ONE shared total: `goodFor` lists them and `remaining` is what is left for all of them together. Defaults to ACTIVE packs. If the search matches several customers it returns them so you can be specific. Pass venueId + a search term. Requires creditPacks:read.',
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      includeInactive: z.boolean().optional().describe('Also include exhausted/expired/refunded packs (default: only ACTIVE)'),
    },
    async ({ venueId, search, includeInactive }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('creditPacks:read', venueId) // mirrors the dashboard route gate

      const matches = await prisma.customer.findMany({
        where: {
          active: true,
          ...base,
          ...(await clientesQueCoinciden(guard, venueId, search)),
        },
        select: { id: true, firstName: true, lastName: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (matches.length === 0) {
        return text({ found: false, error: `No encontré ningún cliente que coincida con "${search}" en este local.` })
      }
      if (matches.length > 1) {
        return text({
          found: false,
          ambiguous: true,
          error: `"${search}" coincide con varios clientes — sé más específico.`,
          matches: matches.map(m => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || '(sin nombre)'),
        })
      }

      const c = matches[0]
      const name = `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || '(sin nombre)'
      const result = await getCustomerPurchases(venueId, {
        customerId: c.id,
        ...(includeInactive ? {} : { status: CreditPurchaseStatus.ACTIVE }),
        limit: 50,
      })
      type Saldo = {
        product?: { name?: string; type?: Tipo } | null
        remainingQuantity: number
        originalQuantity: number
        unlimited?: boolean
        covers?: { name: string; type?: Tipo }[]
      }
      const saldos = (p: unknown) => (p as { itemBalances?: Saldo[] }).itemBalances ?? []
      const tz = result.purchases.some(p => saldos(p).some(b => b.unlimited)) ? await zonaDe(venueId) : null
      return text({
        found: true,
        venueId,
        customer: name,
        count: result.purchases.length,
        // Con más de 50 compras sólo vienen las más nuevas: se dice cuántas hay.
        ...(result.total > result.purchases.length ? { total: result.total } : {}),
        purchases: result.purchases.map(p => {
          const faltas = (p as { faltas?: { noLlego: number; cancelTarde: number } }).faltas
          return {
            pack: (p as { creditPack?: { name?: string } }).creditPack?.name ?? null,
            // ACTIVE | EXHAUSTED | EXPIRED | REFUNDED. hz:c222f6db:D4: en la base una vencida sigue ACTIVE; aquí se dice EXPIRED, como en el panel.
            status: p.displayStatus,
            purchasedAt: p.purchasedAt.toISOString(),
            expiresAt: p.expiresAt?.toISOString() ?? null,
            // hz:79185340:D6: sin estrenar (expiresAt null) sus días corren desde su primera clase; sólo viene en esa compra.
            ...(p.daysFromFirstClass != null ? { daysFromFirstClass: p.daysFromFirstClass } : {}),
            amountPaid: num(p.amountPaid), // pesos
            items: saldos(p).map(b => {
              if (!b.unlimited) {
                return {
                  product: b.product?.name ?? null,
                  remaining: b.remainingQuantity,
                  original: b.originalQuantity,
                  ...sirvePara(b.covers),
                }
              }
              // Reembolsado: su saldo quedó en 0 y «usó 99,999» mentiría.
              if (p.status === CreditPurchaseStatus.REFUNDED) {
                return {
                  product: b.product?.name ?? null,
                  remaining: b.remainingQuantity,
                  original: b.originalQuantity,
                  unlimited: true,
                  display: 'Ilimitado · reembolsado',
                  ...sirvePara(b.covers),
                }
              }
              return {
                product: b.product?.name ?? null,
                remaining: b.remainingQuantity,
                original: b.originalQuantity,
                unlimited: true,
                used: b.originalQuantity - b.remainingQuantity,
                display: p.expiresAt
                  ? `Ilimitado · vence el ${fechaDelNegocio(p.expiresAt, tz!)}`
                  : p.daysFromFirstClass
                    ? `Ilimitado · empieza en su ${primeraDe(saldos(p))} · ${dias(p.daysFromFirstClass)}`
                    : 'Ilimitado',
                ...sirvePara(b.covers),
              }
            }),
            // D679: las faltas de un Ilimitado (no llegó / canceló tarde), por reserva. Sólo se cuentan.
            ...(faltas ? { faltas } : {}),
          }
        }),
      })
    },
  )

  server.tool(
    'redeem_credit',
    'Redeem prepaid credits from a customer\'s pack in a venue you can access — ONE by default, or `quantity` of them at once — e.g. mark that they used a class/session today ("redime una clase a Juan", "redímele 3 shakes"). Find the customer by name/email/phone; if their pack covers several services pass `product` to pick which credit to use. A pack may be good for several classes with ONE shared total: as `product` pass the class they used ("Yin", never the joined name "Hatha o Yin") and it comes out of that total. Because it CONSUMES a prepaid credit (customer value, not trivially reversible), by DEFAULT it only PREVIEWS (remaining → remaining after); call again with confirm:true to apply. If somebody already redeemed that service for that customer in the last 12 hours, or their booking for today already used the credit, the preview says so: ask the operator whether this is ANOTHER one before confirming. This WRITES — requires creditPacks:redeem.',
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      product: z
        .string()
        .optional()
        .describe('Which credit to redeem, by product/service name — required if the customer has credits for several'),
      quantity: z.number().int().min(1).max(99_999).optional().describe('How many credits to redeem from that pack (default 1)'),
      reason: z.string().optional().describe('Optional note for the audit trail (e.g. "asistió a clase 7pm")'),
      confirm: z.boolean().optional().describe('Must be true to actually redeem; without it you get a preview'),
      resolvedBalanceId: z
        .string()
        .optional()
        .describe("With confirm:true, the preview's `resolvedBalanceId`: credits come out of exactly that pack or nothing happens"),
      lastSeenTransactionId: z
        .string()
        .optional()
        .describe(
          "With confirm:true, the preview's `lastSeenTransactionId`: the earlier redemption the preview showed. If there is a newer one, nothing is redeemed and you must ask the operator whether this is ANOTHER one",
        ),
      idempotencyKey: z
        .string()
        .max(64)
        .optional()
        .describe(
          "With confirm:true, the preview's `idempotencyKey`: repeating the SAME confirmation returns the redemption already made instead of redeeming again. Do not make one up",
        ),
    },
    async ({
      venueId,
      search,
      product,
      quantity: cantidad = 1,
      reason,
      confirm,
      resolvedBalanceId,
      lastSeenTransactionId,
      idempotencyKey: llave,
    }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('creditPacks:redeem', venueId) // permiso de MOSTRADOR, espejo de la ruta del POS (no el de catálogo)
      // hz:b32ef103:D1: se confirma el paquete que se VIO. Una vista previa de antes de esta regla no lo trae, y sin él se elegiría otra vez.
      if (confirm && !resolvedBalanceId) {
        return text({
          ok: false,
          needsInput: true,
          error: 'Esta confirmación es de una vista previa anterior: pide la vista previa otra vez.',
        })
      }

      // hz:16b4e757:D3: se perdió la respuesta y repite la MISMA confirmación. Se mira antes de buscar a la clienta: hoy puede haber otra que
      // se llame igual (hz:39ee10e9:D6).
      const siYaEstaba = async () => {
        const hecho = confirm && llave ? await canjeHecho({ venueId_idempotencyKey: { venueId, idempotencyKey: llave } }) : null
        return (
          hecho &&
          text({
            ok: true,
            alreadyRedeemed: true,
            redeemed: hecho.hecho,
            message: `Este canje ya estaba hecho: no se descontó otra vez. ${hecho.quedan}`,
          })
        )
      }
      const yaEstaba = await siYaEstaba()
      if (yaEstaba) return yaEstaba

      const matches = await prisma.customer.findMany({
        where: {
          active: true,
          ...base,
          ...(await clientesQueCoinciden(guard, venueId, search)),
        },
        select: { id: true, firstName: true, lastName: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (matches.length === 0) return text({ ok: false, error: `No encontré ningún cliente que coincida con "${search}" en este local.` })
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${search}" coincide con varios clientes — sé más específico.`,
          matches: matches.map(m => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || '(sin nombre)'),
        })
      }
      const c = matches[0]
      const name = `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || '(sin nombre)'
      const dicho = nombreVisible(guard, venueId, name)

      // Available = ACTIVE purchase that hasn't expired, credits remaining, optionally filtered to the named product.
      // Al confirmar, SÓLO el paquete que se vio: volver a elegir descontaría de otro si el primero cambió mientras tanto. Y tenga lo que tenga:
      // por qué ya no se puede lo dice el servicio, que antes pregunta si no es el mismo canje (Codex código r8 #4).
      const elVisto = confirm ? resolvedBalanceId : undefined
      // «Yoga» también encuentra «Yoga prenatal»: si la clienta tiene o tuvo uno que se llama justo así, es ése (Codex código r11 #1).
      // Y puede ser la primera clase del saldo o cualquiera de las que comparten su total (hz:cf6cbc51:D5).
      const queSirvaPara = (name: Prisma.StringFilter<'Product'>): Prisma.CreditItemBalanceWhereInput => ({
        OR: [{ product: { name } }, { alsoCovers: { some: { product: { name } } } }],
      })
      const justoAsi = queSirvaPara({ equals: product, mode: 'insensitive' })
      const loHaTenido =
        product &&
        !elVisto &&
        (await prisma.creditItemBalance.findFirst({
          where: { creditPackPurchase: { venueId, customerId: c.id }, ...justoAsi },
          select: { id: true },
        }))
      const delServicio: Prisma.CreditItemBalanceWhereInput = !product
        ? {}
        : loHaTenido
          ? justoAsi
          : queSirvaPara({ contains: product, mode: 'insensitive' })
      const balances = await prisma.creditItemBalance.findMany({
        where: {
          ...(elVisto ? { id: elVisto } : { remainingQuantity: { gt: 0 } }),
          creditPackPurchase: {
            venueId,
            customerId: c.id,
            ...(elVisto ? {} : { status: CreditPurchaseStatus.ACTIVE, OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }] }),
          },
          ...delServicio,
        },
        select: {
          id: true,
          productId: true,
          remainingQuantity: true,
          unlimited: true,
          product: { select: { name: true } },
          ...OTRAS_NOMBRES,
          creditPackPurchase: {
            select: {
              id: true,
              expiresAt: true,
              daysFromFirstClass: true,
              creditPack: { select: { name: true } },
              itemBalances: { select: { id: true, remainingQuantity: true } },
            },
          },
        },
      })
      // Otra vez, antes de «ya no hay»: ese canje pudo ser el último crédito (hz:16b4e757:D3, Codex r6 #5). Y después de leer los saldos: si la
      // gemela terminó mientras se buscaba a la clienta, aquí ya se ve (r7 #3).
      const yaQuedo = await siYaEstaba()
      if (yaQuedo) return yaQuedo
      if (balances.length === 0) {
        if (elVisto) return text({ ok: false, error: 'No encontré el paquete que se vio. Pide otra vista previa.' })
        // El último pudo usarse hace rato, con la respuesta perdida: quién y a qué hora se dice antes de «no tiene» (Codex código r9 #4).
        const usado = await yaMovido(prisma, { venueId, customerId: c.id, creditItemBalance: delServicio }, -1)
        const yaUsado =
          usado &&
          (await ultimoMovimiento(prisma, { ...usado.cuentan[0].creditItemBalance, creditPackPurchase: { venueId, customerId: c.id } }, -1))
        return text({
          ok: false,
          error:
            (yaUsado ? `${yaUsado.texto} ` : '') +
            (product
              ? `${dicho} no tiene créditos disponibles de "${product}".`
              : `${dicho} no tiene créditos activos disponibles para canjear.`),
        })
      }
      // If no product filter and the customer has credits for several DIFFERENT services, ask which.
      // hz:cf6cbc51:D5: dos sirven para lo mismo si sus clases, por nombre, son las mismas; uno solo para varias no pregunta.
      const clases = balances.map(b => enOrden(clasesCompradas(b).map(c => c.name)))
      if (!product && new Set(clases.map(c => JSON.stringify(c))).size > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `${dicho} tiene créditos de varios servicios — especifica cuál con "product".`,
          available: enOrden(clases.flat()),
        })
      }
      // Auto-pick the soonest-expiring matching balance (nulls last) — shown in the preview so the
      // operator confirms the exact pack; never silently picks across services (handled above).
      // hz:b32ef103:D1: entre los que alcanzan para `quantity` (un Ilimitado, sólo de uno en uno). Si ninguno alcanza, el que más tiene,
      // para decirlo abajo: nunca se juntan créditos de dos paquetes.
      const alcanzan = balances.filter(b => b.remainingQuantity >= cantidad && !(b.unlimited && cantidad > 1))
      const venceEn = (b: (typeof balances)[number]) => b.creditPackPurchase.expiresAt?.getTime() ?? Infinity
      const sinEstrenar = ({ creditPackPurchase: c }: (typeof balances)[number]) => c.daysFromFirstClass != null && !c.expiresAt
      // hz:cf6cbc51:D5: si vencen igual: al final el que sigue sin estrenar (este canje le pondría a correr sus días); luego el Ilimitado
      // (no gasta nada), el que sirve para menos clases (deja libre el más flexible), el que tiene menos y al final por id.
      // Dos sin vencimiento restan `NaN`, y el `||` lo pasa al siguiente criterio.
      const target =
        alcanzan.length > 0
          ? alcanzan.sort(
              (a, b) =>
                venceEn(a) - venceEn(b) ||
                Number(sinEstrenar(a)) - Number(sinEstrenar(b)) ||
                Number(!!b.unlimited) - Number(!!a.unlimited) ||
                clasesDe(a).length - clasesDe(b).length ||
                a.remainingQuantity - b.remainingQuantity ||
                a.id.localeCompare(b.id),
            )[0]
          : [...balances].sort((a, b) => Number(!!a.unlimited) - Number(!!b.unlimited) || b.remainingQuantity - a.remainingQuantity)[0]
      const productName = conNombreJunto(target).product?.name ?? '(servicio)'
      const suyas = sirvePara(target.alsoCovers?.length ? clasesCompradas(target) : undefined)
      const packName = target.creditPackPurchase.creditPack?.name ?? '(paquete)'

      // D679: un Ilimitado no tiene «restante»: se registra un uso.
      const ilimitado = target.unlimited === true
      // hz:b32ef103:D1: lo que el SERVIDOR va a rechazar se dice desde la vista previa, sin enseñar un saldo negativo.
      if (ilimitado && cantidad > 1) return text({ ok: false, error: 'Un paquete Ilimitado se canjea de uno en uno.' })
      // Lo que ya se le canjeó hace rato se dice desde aquí: confirmar esta vista previa es decir que es otro (hz:16b4e757:D3).
      const previo = confirm
        ? null
        : await ultimoMovimiento(prisma, { ...target, creditPackPurchase: { venueId, customerId: c.id } }, -cantidad)
      // Leído junto con lo descontado: el de arriba es de antes, y una reserva que quedó en medio lo desmentía.
      const saldo = previo?.remaining ?? target.remainingQuantity
      if (!confirm && saldo < cantidad) {
        const quedan = saldo === 1 ? 'le queda 1' : `le quedan ${saldo}`
        return text({
          ok: false,
          error: `${previo ? `${previo.texto} ` : ''}Al paquete "${packName}" de ${dicho} sólo ${quedan} de "${productName}": no alcanza para canjear ${cantidad}.`,
        })
      }
      const restante = saldo - cantidad
      // hz:79185340:D6 (Codex código r1 H8, revisión final M2): sin estrenar, este canje es el que pone la fecha.
      const { expiresAt, daysFromFirstClass } = target.creditPackPurchase
      const zona = !confirm && (ilimitado || daysFromFirstClass != null) ? await zonaDe(venueId) : ''
      const este = `Con este ${cantidad === 1 ? 'uso' : 'canje'}`
      let estrena = ''
      if (!confirm && daysFromFirstClass != null) {
        // Lo que va a escribir `recalcularVigencia`: cuenta desde el uso más temprano, y éste es de hoy (Codex existencias r1 H9).
        const compra = target.creditPackPurchase.id
        const primera = (await usosVivos(prisma, [compra])).get(compra)?.[0]?.hora
        const ahora = new Date()
        const vencera = vencimientoDesde(primera && primera < ahora ? primera : ahora, daysFromFirstClass, zona)
        if (!expiresAt)
          estrena = ` ${este} empieza a contar su vigencia de ${dias(daysFromFirstClass)}: hoy, hasta el ${fechaDelNegocio(vencera, zona)}.`
        else if (vencera.getTime() !== expiresAt.getTime())
          estrena = ` ${este} sus ${dias(daysFromFirstClass)} cuentan desde hoy: vence el ${fechaDelNegocio(vencera, zona)} y no el ${fechaDelNegocio(expiresAt, zona)}.`
      }
      const vence = zona && ilimitado && expiresAt ? fechaDelNegocio(expiresAt, zona) : null

      // Se acaba el paquete entero, no sólo esa clase: deja de estar activo.
      const seAcaba =
        restante === 0 && target.creditPackPurchase.itemBalances.every(b => b.id === target.id || b.remainingQuantity === 0)
          ? ' Con esto se acaba el paquete.'
          : ''

      const seAnota = reason ? ` Se anota: «${reason}».` : ''
      const aviso = previo ? `${previo.texto} ¿Es otro? Pregúntaselo a la persona antes de confirmar. ` : ''
      // Lo que enseñó ESTA vista previa. Si la pidieron con los argumentos de otra que sí enseñó algo, `''` lo borra: sin nada, el catálogo conserva lo
      // de aquélla y el «Sí» valdría para algo que hoy no se dijo (Codex D4 r2 #2).
      const seVio = previo?.lastTransactionId ?? (lastSeenTransactionId && '')

      if (!confirm && ilimitado) {
        return text({
          ok: false,
          requiresConfirmation: true,
          resolvedBalanceId: target.id,
          lastSeenTransactionId: seVio,
          idempotencyKey: `mcp-${randomUUID()}`,
          preview: {
            customer: name,
            product: productName,
            pack: packName,
            expiresAt: target.creditPackPurchase.expiresAt?.toISOString() ?? null,
            remaining: target.remainingQuantity,
            after: restante,
            unlimited: true,
            ...suyas,
          },
          message: `${aviso}Se registra 1 uso de «${productName}» del paquete ilimitado «${packName}» de ${name}${vence ? `, que vence el ${vence}` : ''}.${estrena}${seAnota}`,
        })
      }

      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          resolvedBalanceId: target.id,
          lastSeenTransactionId: seVio,
          idempotencyKey: `mcp-${randomUUID()}`,
          preview: {
            customer: name,
            product: productName,
            pack: packName,
            expiresAt: target.creditPackPurchase.expiresAt?.toISOString() ?? null,
            remaining: saldo,
            after: restante,
            ...suyas,
          },
          message: `${aviso}Se ${cantidad === 1 ? 'usa' : 'usan'} ${creditos(cantidad)} de «${productName}» del paquete «${packName}» de ${name}: hoy tiene ${saldo} y ${restante === 1 ? 'quedaría' : 'quedarían'} ${restante}.${seAcaba}${estrena}${seAnota}`,
        })
      }

      // CreditTransaction.createdById FKs to StaffVenue.id (NOT Staff.id) — resolve the caller's
      // staff-venue row for attribution, exactly like the dashboard controller (getStaffVenueId).
      // Passing scope.staffId (a Staff.id) would violate the FK and roll the redemption back.
      const sv = await prisma.staffVenue.findFirst({ where: { staffId: scope.staffId, venueId }, select: { id: true } })
      if (!sv) return text({ ok: false, error: 'No pude resolver tu asignación a este local para registrar el canje.' })

      try {
        // service re-validates active/expiry/remaining
        const tx = await redeemItemManually(venueId, target.id, sv.id, reason, llave, cantidad, lastSeenTransactionId ?? null)
        await auditMcpWrite(scope, {
          action: 'CREDIT_REDEEMED',
          entity: 'CreditItemBalance',
          entityId: target.id,
          venueId,
          data: { customer: name, product: productName, pack: packName, quantity: cantidad, reason: reason ?? null },
        })
        const hecho = await canjeHecho({ id: tx.id })
        return text({
          ok: true,
          redeemed: hecho?.hecho ?? null,
          message:
            `Se ${ilimitado ? 'registró 1 uso' : `${cantidad === 1 ? 'usó' : 'usaron'} ${creditos(cantidad)}`} de «${productName}» de ${dicho}. ${hecho?.quedan ?? ''}`.trim(),
        })
      } catch (err) {
        // Alguien se lo canjeó después de la vista previa: nadie ha dicho que éste sea otro.
        if (err instanceof AppError && err.code === 'CREDIT_LOOKS_REPEATED') {
          return text({
            ok: false,
            needsInput: true,
            question: `${err.message} ¿Es otro? Pregúntaselo a la persona. Sólo si dice que sí, pide otra vista previa y confírmala.`,
          })
        }
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'sell_credit_pack',
    'Sell a prepaid pack to a customer IN PERSON in a venue you can access — grants the credits after they pay at the POS ("véndele el paquete de 10 clases a Juan"). Find the customer by name/email/phone and the pack by name. A pack may be good for several classes with ONE shared total: `goodFor` in the preview lists them. Because it CREATES a paid purchase (records the pack list price + grants credits), by DEFAULT it only PREVIEWS; call again with confirm:true to apply. The amount is ALWAYS the pack list price — it cannot be overridden from here; for a discounted sale, record the payment in the POS instead. This WRITES — requires creditPacks:sell.',
    {
      venueId: z.string().describe('Venue that owns the customer + pack (must be in your scope)'),
      customerSearch: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      packSearch: z.string().min(1).describe('Credit pack name (partial, case-insensitive)'),
      note: z.string().optional().describe('Optional note for the audit trail'),
      confirm: z.boolean().optional().describe('Must be true to actually sell; without it you get a preview'),
    },
    async ({ venueId, customerSearch, packSearch, note, confirm }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('creditPacks:sell', venueId) // permiso de MOSTRADOR, espejo de la ruta del POS (no el de catálogo)

      // NOTE: intentionally NOT gated on canVenueChargeOnline / an e-commerce
      // merchant. This is an IN-PERSON sale — the customer pays at the POS
      // terminal (cash/card), so no online rail is involved. Only the PUBLIC
      // widget checkout (creditPack.public.service.createCheckoutSession) needs
      // a chargeable Stripe Connect merchant. Do not "fix" this by adding the gate.

      const customers = await prisma.customer.findMany({
        where: {
          active: true,
          ...base,
          ...(await clientesQueCoinciden(guard, venueId, customerSearch)),
        },
        select: { id: true, firstName: true, lastName: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (customers.length === 0) return text({ ok: false, error: `No encontré ningún cliente que coincida con "${customerSearch}".` })
      if (customers.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${customerSearch}" coincide con varios clientes — sé más específico.`,
          matches: customers.map(m => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || '(sin nombre)'),
        })
      }
      const c = customers[0]
      const customerName = `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || '(sin nombre)'

      const packs = await prisma.creditPack.findMany({
        where: { venueId, active: true, name: { contains: packSearch, mode: 'insensitive' as const } },
        select: {
          id: true,
          name: true,
          price: true,
          currency: true,
          maxPerCustomer: true,
          validityDays: true,
          validityStartsOnFirstClass: true,
          items: { select: { quantity: true, unlimited: true, product: { select: CLASE_CON_BANDERAS }, ...OTRAS_CLASES } },
        },
        take: 5,
      })
      if (packs.length === 0) return text({ ok: false, error: `No encontré ningún paquete activo que coincida con "${packSearch}".` })
      if (packs.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${packSearch}" coincide con varios paquetes — sé más específico.`,
          matches: packs.map(p => p.name),
        })
      }
      const pack = packs[0]
      // Las condiciones que se enseñaron (y ya se cobraron), en la misma foto con que se entrega: si el dueño las cambió, no se entregan otras.
      let foto: ReturnType<typeof fotoDelPaquete>
      try {
        foto = fotoDelPaquete(pack)
      } catch {
        // Sin foto no hay con qué comprobar que se entrega lo que se enseñó (Codex r10 #1). La caja tampoco ofrece un paquete así.
        return text({
          ok: false,
          notSellable: true,
          error: `El paquete "${pack.name}" no se puede vender: revisa su moneda, sus clases y su vigencia en el panel. No cobres todavía.`,
        })
      }
      const otro = cayoEnOtro([c.id, pack.id, foto])
      if (otro) return otro
      const items = pack.items.map(i => conTodasSusClases(i, aceptaPaquetes))
      // hz:3a184f5b:D5: SÓLO en la vista previa: con ella la cajera cobra por fuera (Codex D5 r1 #4). Al confirmar ya cobró:
      // se entrega aunque la clase se haya apagado entre medias (Codex D5 r2 #1), como toda entrega de lo cobrado.
      const noAceptan = confirm ? [] : clasesQueNoAceptanPaquetes(items)
      if (noAceptan.length > 0) {
        return text({
          ok: false,
          notSellable: true,
          error:
            `El paquete "${pack.name}" no se puede vender: ${noAceptan.map(n => `«${n}»`).join(', ')} no acepta paquetes. ` +
            'Prende «Acepta paquetes de créditos» en su ficha (si la borraron, quítala del paquete o desactiva el paquete). No cobres todavía.',
        })
      }
      // El precio lo manda el catálogo, no quien llama.
      const price = num(pack.price)

      if (!confirm) {
        // Codex D5 r3 #1: el tope por cliente también se dice ANTES de la vista previa (la entrega lo exige y la cajera ya cobró).
        if (pack.maxPerCustomer != null) {
          const previas = await prisma.creditPackPurchase.count({
            where: { venueId, customerId: c.id, creditPackId: pack.id, status: { not: CreditPurchaseStatus.REFUNDED } },
          })
          if (previas >= pack.maxPerCustomer) {
            return text({
              ok: false,
              notSellable: true,
              error: `${nombreVisible(guard, venueId, customerName)} ya compró el máximo de ${pack.maxPerCustomer} de "${pack.name}". No cobres.`,
            })
          }
        }
        // hz:79185340:D6 (Codex código r1 H8): con el interruptor la compra nace sin estrenar; sus días corren desde su primera clase.
        const vigencia = !pack.validityDays
          ? 'No vence.'
          : pack.validityStartsOnFirstClass
            ? `Vale ${dias(pack.validityDays)} desde su ${primeraDe(items)}.`
            : `Vale ${dias(pack.validityDays)} desde la entrega: si es hoy, hasta el ${fechaDelNegocio(new Date(Date.now() + pack.validityDays * 86_400_000), await zonaDe(venueId))}.`
        siSeRepite({ sin: ['customerSearch', 'packSearch'] })
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            customer: customerName,
            pack: pack.name,
            amountPaid: price,
            includes: items.map(renglonDelPaquete),
          },
          message: `Se le entrega a ${customerName} el paquete «${pack.name}» de ${formatoPesos(price ?? 0)}: ${loQueTrae(items.map(i => ({ ...i, cuantos: i.quantity })))}. ${vigencia} Aquí no se cobra: los ${formatoPesos(price ?? 0)} se cobran aparte, y se suman a lo que ha gastado.${note ? ` Se anota: «${note}».` : ''}`,
        })
      }

      // createdById FKs to StaffVenue.id — resolve the caller's staff-venue row (same as redeem_credit).
      const sv = await prisma.staffVenue.findFirst({ where: { staffId: scope.staffId, venueId }, select: { id: true } })
      if (!sv) return text({ ok: false, error: 'No pude resolver tu asignación a este local para registrar la venta.' })

      try {
        const purchase = await sellPackInPerson(venueId, pack.id, c.id, sv.id, { note, foto })
        await auditMcpWrite(scope, {
          action: 'CREDIT_PACK_SOLD',
          entity: 'CreditPackPurchase',
          entityId: purchase?.id ?? '',
          venueId,
          data: { customer: customerName, pack: pack.name, amountPaid: price },
        })
        // Con la llave ya usada contesta la compra sin sus saldos; aquí no viaja llave.
        type Saldos = Array<Omit<Parameters<typeof loQueTrae>[0][number], 'cuantos'> & { remainingQuantity: number }>
        const saldos = purchase && 'itemBalances' in purchase ? (purchase.itemBalances as Saldos) : null
        return text({
          ok: true,
          sold: { customer: customerName, pack: pack.name, amountPaid: price, purchaseId: purchase?.id ?? null },
          message:
            (saldos
              ? `Paquete entregado: ${customerName} ya tiene ${loQueTrae(saldos.map(b => ({ ...b, cuantos: b.remainingQuantity })))}`
              : `Paquete entregado a ${customerName}`) +
            `${purchase?.expiresAt ? `, hasta el ${fechaDelNegocio(purchase.expiresAt, await zonaDe(venueId))}` : ''}. No se registró ningún cobro.`,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'change_credit_pack_expiration',
    'Change the day a pack a customer ALREADY bought expires, in a venue you can access — extend it, bring it forward, or revive an expired one ("el paquete de Ana vence el 9 de marzo, lo compró antes"). The pack works through the END of that day (venue-local). It does NOT change the purchase date, the credits left, or reservations already made: the answer says how many are left after the new date. A pack that counts its days from the first class stops doing so and keeps the fixed date. Find the customer by name/email/phone; if they have several packs, pick one with `purchaseId`. By DEFAULT it only PREVIEWS; call again with confirm:true to apply. This WRITES — requires creditPacks:update.',
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      expiresOn: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Last day the pack can be used, YYYY-MM-DD, venue-local: from today up to 5 years ahead'),
      reason: z.string().trim().min(1).max(500).describe('Why it changes; it stays in the audit trail'),
      purchaseId: z.string().optional().describe('Which purchase, when the customer has several'),
      page: z.number().int().min(1).optional().describe('Page of the customer purchases (20 each, newest first) when they have more'),
      confirm: z.boolean().optional().describe('Must be true to actually change it; without it you get a preview'),
      expectedUpdatedAt: z
        .string()
        .datetime()
        .optional()
        .describe("With confirm:true, the preview's `expectedUpdatedAt`: if the pack changed since, nothing is written"),
    },
    async ({ venueId, search, expiresOn, reason, purchaseId, page, confirm, expectedUpdatedAt }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('creditPacks:update', venueId) // el de la ruta del panel
      if (confirm && !(purchaseId && expectedUpdatedAt)) {
        return text({ ok: false, needsInput: true, error: 'Falta lo que enseñó la vista previa: pídela otra vez.' })
      }

      const clientes = await prisma.customer.findMany({
        where: { active: true, ...base, ...(await clientesQueCoinciden(guard, venueId, search)) },
        select: { id: true, firstName: true, lastName: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      const nombreDe = (c: (typeof clientes)[number]) => `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || '(sin nombre)'
      if (clientes.length === 0) return text({ ok: false, error: `No encontré ningún cliente que coincida con "${search}" en este local.` })
      if (clientes.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${search}" coincide con varios clientes — sé más específico.`,
          matches: clientes.map(nombreDe),
        })
      }

      const where = {
        venueId,
        customerId: clientes[0].id,
        status: { not: CreditPurchaseStatus.REFUNDED },
        ...(purchaseId ? { id: purchaseId } : {}),
      }
      const POR_PAGINA = 20
      const pagina = purchaseId ? 1 : (page ?? 1)
      // Una sola foto: si entra otra compra entre contar y leer, no se elige una sin preguntar (Codex código r2 #1).
      const [total, compras] = await prisma.$transaction(
        [
          prisma.creditPackPurchase.count({ where }),
          prisma.creditPackPurchase.findMany({
            where,
            select: {
              id: true,
              purchasedAt: true,
              expiresAt: true,
              daysFromFirstClass: true,
              updatedAt: true,
              creditPack: { select: { name: true } },
              itemBalances: { select: { product: { select: { type: true } }, ...OTRAS_NOMBRES } },
            },
            orderBy: [{ purchasedAt: 'desc' }, { id: 'desc' }],
            skip: (pagina - 1) * POR_PAGINA,
            take: POR_PAGINA,
          }),
        ],
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      )
      const cliente = nombreDe(clientes[0])
      if (total === 0) return text({ ok: false, error: `${cliente} no tiene un paquete al que cambiarle el vencimiento.` })
      if (compras.length === 0)
        return text({
          ok: false,
          error: `No hay página ${pagina}: ${cliente} sólo tiene ${total === 1 ? '1 paquete' : `${total} paquetes`}.`,
        })
      const tz = await zonaDe(venueId)
      const vence = (c: (typeof compras)[number]) =>
        c.expiresAt
          ? `vence el ${fechaDelNegocio(c.expiresAt, tz)}`
          : c.daysFromFirstClass
            ? `empieza en su ${primeraDe(c.itemBalances)} · ${dias(c.daysFromFirstClass)}`
            : 'sin vencimiento'
      if (total > 1) {
        const pages = Math.ceil(total / POR_PAGINA)
        return text({
          ok: false,
          ambiguous: true,
          error:
            `${cliente} tiene ${total} paquetes: pregunta cuál y manda su "purchaseId".` +
            (pages > 1 ? ` Ésta es la página ${pagina} de ${pages}: pide las demás con "page".` : ''),
          total,
          page: pagina,
          pages,
          purchases: compras.map(c => ({
            purchaseId: c.id,
            pack: c.creditPack.name,
            purchasedOn: fechaDelNegocio(c.purchasedAt, tz),
            expiration: vence(c),
          })),
        })
      }
      const compra = compras[0]

      if (!confirm) {
        const no = await noSePuede(() => juzgarVencimiento(compra, expiresOn, tz))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          purchaseId: compra.id,
          expectedUpdatedAt: compra.updatedAt.toISOString(),
          preview: {
            customer: cliente,
            pack: compra.creditPack.name,
            purchasedOn: fechaDelNegocio(compra.purchasedAt, tz),
            now: vence(compra),
            expiresOn,
            reason,
          },
          message:
            `Esto CAMBIARÁ el vencimiento de "${compra.creditPack.name}" de ${cliente}, comprado el ${fechaDelNegocio(compra.purchasedAt, tz)}: hoy ${vence(compra)}; servirá hasta el final del ${expiresOn}.` +
            `${compra.daysFromFirstClass ? ` Deja de contar desde su ${primeraDe(compra.itemBalances)}.` : ''} Vuelve a llamar con confirm:true para aplicar.`,
        })
      }

      try {
        // Su propia bitácora va en la misma transacción, con la procedencia MCP: aquí no se deja otra.
        const r = await cambiarVencimiento(
          venueId,
          compra.id,
          { expiresOn, reason, lastSeenUpdatedAt: new Date(expectedUpdatedAt!) },
          scope.staffId,
          await mcpProvenance(scope),
        )
        return text({
          ok: true,
          changed: { customer: cliente, pack: compra.creditPack.name, purchaseId: r.id, expiresAt: r.expiresAt.toISOString() },
          reservationsAfter: r.reservationsAfter,
          ...(r.reservationsAfter > 0
            ? {
                message: `Le ${r.reservationsAfter === 1 ? 'queda 1 reserva' : `quedan ${r.reservationsAfter} reservas`} después de esa fecha; no se cancelaron.`,
              }
            : {}),
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )
}
