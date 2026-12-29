import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { z } from 'zod'
import logger from '@/config/logger'
import AppError, { BadRequestError } from '@/errors/AppError'
import { requestDepositBodySchema } from '@/schemas/dashboard/reservation.schema'
import { markNoShow, reservaCambiada } from '@/services/dashboard/reservation.dashboard.service'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { politicaConQueReservo } from '@/services/reservation/politicaConQueReservo'
import {
  anticipoEnLaFicha,
  cobradoSoloLoQueFaltaba,
  devolverAnticipo,
  exigirQueSeMande,
  exigirQueSeQuite,
  mandarLigaDelAnticipo,
  nadaPorContestar,
  pedirAnticipo,
  quedarseConElDeposito,
  quitarAnticipo,
  reenviarLigaDelAnticipo,
  todaviaNoEsElDia,
} from '@/services/reservation/anticipoDelPersonal.service'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { CONTACTO_DE_LA_FICHA, contactoDeLaReserva } from '@/services/reservation/contactoDeLaReserva'
import { totalDeLaLlegada } from '@/services/reservation/cuentaDeLaLlegada'
import { laCitaEsta } from '@/services/reservation/estadoDeCita'
import { creditosDeLaReserva } from '@/services/reservation/loYaPagadoDeLaReserva'
import {
  DEPOSIT_ALREADY_ANSWERED,
  enPesos,
  loPidioElPersonal,
  palabraDelDeposito,
  revisarRespuesta,
  textoDeLaRespuesta,
  type Respuesta,
} from '@/services/reservation/preguntaDelAnticipo'
import { COMO_LO_DEJO } from '@/services/reservation/reservationPrepaymentPredicates'
import type { UndoNoShowPlan } from '@/services/reservation/undoNoShow.service'
import {
  vistaPreviaDeCobrado,
  vistaPreviaDeDevolver,
  vistaPreviaDeNoCobrado,
  vistaPreviaDePedir,
  vistaPreviaDeQuedarse,
} from '@/services/reservation/vistaPreviaDelAnticipo'
import prisma from '@/utils/prismaClient'
import { auditMcpWrite, mcpProvenance } from '../audit'
import { CONFIRMATION_TTL, issueConfirmation, validConfirmation } from '../confirmation'
import { createGuard } from '../guard'
import { planGateMessage } from '../planGate'
import { text } from '../respond'
import type { McpScope } from '../scope'
import { describeNoShowUndo, reservationToolError, RESERVATIONS_GATE } from './reservations'

async function leer(where: Prisma.ReservationWhereInput) {
  const cita = await prisma.reservation.findFirst({
    where,
    include: { customer: { select: CONTACTO_DE_LA_FICHA }, venue: { select: { timezone: true } } },
  })
  return cita && { cita, ficha: await anticipoEnLaFicha(cita) }
}
type Leida = NonNullable<Awaited<ReturnType<typeof leer>>>
type Cita = Leida['cita']

const comoEsta = ({
  cita,
  ficha: { depositPayable, depositPayUrl, depositQuestion: pregunta, depositDecision: decision, depositAtRegister: enLaCaja },
}: Leida) => ({
  confirmationCode: cita.confirmationCode,
  status: cita.status,
  depositRequestedByStaff: loPidioElPersonal(cita),
  depositAmount: cita.depositAmount && Number(cita.depositAmount),
  depositStatus: cita.depositStatus,
  refundStatus: cita.refundStatus,
  // hz:0e9fdf20:D24: lo dejó en la caja (CASH o TRANSFER). Se recibe y se devuelve en el punto de venta, nunca desde aquí.
  depositPaidAtRegister: enLaCaja && {
    paidWith: enLaCaja.paidWith,
    receivedBy: enLaCaja.receivedBy,
    canPayBackAtRegister: enLaCaja.canPayBack,
    returnedBy: enLaCaja.returnedBy,
  },
  depositPayable,
  payUrl: depositPayUrl,
  depositLinkSentLocal: cita.depositLinkSentAt && formatInTimeZone(cita.depositLinkSentAt, cita.venue.timezone, 'yyyy-MM-dd HH:mm'),
  depositQuestion: pregunta && {
    amount: Number(pregunta.amount),
    sinceLocal: formatInTimeZone(pregunta.since, cita.venue.timezone, 'yyyy-MM-dd HH:mm'),
    orderWithoutDeposit: pregunta.orderWithoutDeposit?.orderNumber ?? null,
  },
  // Con las palabras de `answer`: en una cancelada, «ya se los descontamos» es charged_remainder. `cancelOptions`, con las de cancel_reservation.
  depositDecision: decision && {
    amount: Number(decision.amount),
    options: decision.options.map(o => (o === 'SETTLED' ? 'charged_remainder' : o.toLowerCase())),
    onCancel: decision.onCancel?.toLowerCase() ?? null,
    cancelOptions: decision.cancelOptions.map(o => o.toLowerCase()),
  },
})

/** Lo que se confirma: con cualquiera de estos distinto, el «sí» era sobre otra cosa. `updatedAt`: también si cambió y volvió a como estaba. */
const huella = ({ cita: c }: Leida) =>
  JSON.stringify([
    c.updatedAt,
    c.status,
    c.startsAt,
    c.depositStatus,
    c.depositAmount,
    c.depositRequestedAt,
    c.depositLinkSentAt,
    c.depositSettledAt,
    c.refundStatus,
  ])

const yaLlego = ({ status }: Cita) => status === 'CHECKED_IN' || status === 'COMPLETED'
const enSuHora = (cuando: Date, { venue }: Cita) => formatInTimeZone(cuando, venue.timezone, 'EEE d MMM, HH:mm', { locale: es })
/** En «No asistió» o cancelada: ya no hay cita que cobrar, y al CLIENTE se le avisa lo que se decida. */
const yaTermino = ({ status }: Cita) => status === 'NO_SHOW' || status === 'CANCELLED'
const SE_LE_AVISA = 'Se le avisa por correo, si lo dejó.'
/** hz:0e9fdf20:D4 · Qué pasó con el dinero de quien no vino: marcarlo no lo decide. */
const suDineroSiNoVino = ({ depositAmount, depositStatus, depositPaidWith }: Cita) =>
  depositPaidWith
    ? `Sus ${enPesos(depositAmount!)} se dejaron ${COMO_LO_DEJO[depositPaidWith]}: si se le devuelven, es en el punto de venta, desde su cita.`
    : depositStatus === 'FORFEITED'
      ? `El negocio se quedó con sus ${enPesos(depositAmount!)}: si se los quieren regresar, contesta refund.`
      : `Sus ${enPesos(depositAmount!)} quedan por decidir: después contesta refund o keep.`
const YA_ESTABA = 'Eso ya estaba hecho; esta vez no se hizo nada nuevo'
const alTelefono = (phone: string) => `por WhatsApp al teléfono que termina en ${phone.slice(-4)}`

/** Lo que cambia por marcar su llegada; desde «No se presentó» es la corrección de «Sí llegó», con lo que revierte. */
function suLlegada(cita: Cita, corrige: UndoNoShowPlan | null): string[] {
  if (yaLlego(cita) || cita.status === 'CANCELLED') return []
  if (!corrige) return ['Se marca su llegada.']
  const { creditToReconsume, clearFee, restoreDeposit, pending } = corrige
  const revierte = creditToReconsume > 0 || clearFee || restoreDeposit || pending.length > 0
  return ['Estaba como «No se presentó»: pasa a «Sí llegó».', ...(revierte ? describeNoShowUndo(corrige) : [])]
}

/** La devolución se pide y después sale: nunca se dice que ya la tiene si no ha salido. */
const comoVaLaDevolucion = (cuanto: string, listo: string) => (cita?: Cita) => {
  if (cita?.refundStatus === 'FAILED')
    return {
      ok: false,
      code: 'DEPOSIT_REFUND_FAILED',
      error: `Quedó anotado, pero la devolución de ${cuanto} a su tarjeta no salió. No le digas que ya la tiene: revísala en la ficha de la cita.`,
    }
  let como = `la devolución de ${cuanto} quedó pedida; revisa su estado en la ficha de la cita.`
  if (cita?.depositPaidWith) como = `se le devolvieron ${cuanto} ${COMO_LO_DEJO[cita.depositPaidWith]}, en el punto de venta.`
  else if (cita?.refundStatus === 'SUCCEEDED')
    como = `se le regresaron ${cuanto} a su tarjeta. Su banco puede tardar unos días en mostrarlos.`
  else if (cita) como = `la devolución de ${cuanto} quedó pedida. Todavía no sale; el sistema la sigue intentando solo.`
  return { message: `${listo}: ${como}` }
}

/** La devolución ya estaba pedida: si no salió, tampoco se dice que ya estaba hecho. */
const yaSePidioDevolver = (cita: Cita, dicho: string) => ({
  ok: true,
  alreadyDone: cita.refundStatus !== 'FAILED',
  ...comoVaLaDevolucion(enPesos(cita.depositAmount!), dicho)(cita),
})

/** Lo que contesta después de hacerlo, con la cita como quedó (sin ella si no se pudo volver a leer). */
type Hecho = (cita?: Cita) => Record<string, unknown>
type Paso = { contesta: Record<string, unknown> } | { queSeHace: string[]; hacer: () => Promise<Hecho> }
/** El «sí» repetido (se perdió la respuesta del primero): si el SERVIDOR se niega con `code` porque ya está hecho ESO MISMO, cómo quedó. */
type YaHecho = (code: string | undefined, cita: Cita) => Record<string, unknown> | false

const TOKEN = z
  .string()
  .max(2048)
  .optional()
  .describe('Omit on the first call (preview). On the second call, the confirmationToken of the preview, with the same other arguments.')
const DE_LA_CITA = {
  venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
  confirmationCode: z.string().min(1).describe('Reservation confirmation code, e.g. RES-PK6JHD'),
}

const RESPUESTAS = {
  not_charged: 'NOT_CHARGED',
  charged_remainder: 'CHARGED_REMAINDER',
  charged_all: 'CHARGED_ALL',
  no_show: 'NO_SHOW',
} as const

// hz:0e9fdf20:D1 · El anticipo que pide el personal: las mismas operaciones y permisos que las rutas del panel. Sólo en el modo libre (`/mcp`).
// Contestar qué pasó con el dinero sirve también para lo que se pagó al reservar (hz:0e9fdf20:D4).
export function registerReservationDepositTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)
  const { staffId } = scope

  /**
   * Los dos pasos de las dos tools. `preparar` corre SIEMPRE, también con el «sí»: revisa en el servidor que hoy se pueda y dice qué pasa.
   * El token va atado a ese texto y a cómo estaba el anticipo, así que nada se ejecuta sobre algo distinto de lo que leyó la persona.
   */
  async function enDosPasos(
    tool: string,
    permiso: string,
    { venueId, confirmationCode, confirmationToken }: { venueId: string; confirmationCode: string; confirmationToken?: string },
    pedido: Record<string, unknown>,
    yaHecho: YaHecho,
    preparar: (leida: Leida) => Promise<Paso>,
  ) {
    const where = guard.venueFilter(venueId)
    guard.requirePermission(permiso, venueId)
    const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
    if (gate) return text({ ok: false, planRequired: true, error: gate })
    const leida = await leer({ ...where, confirmationCode })
    if (!leida) return text({ ok: false, error: `No encontré la reservación ${confirmationCode} en ese negocio.` })
    const { cita } = leida
    const estado = comoEsta(leida)
    const token = confirmationToken?.trim()
    const otraVista = (porque: string) =>
      text({
        ...estado,
        ok: false,
        code: 'DEPOSIT_CONFIRMATION_INVALID',
        error: `Esta vez no se hizo nada nuevo: ${porque}. Pide una vista previa nueva llamando sin confirmationToken y confírmala tal cual.`,
      })

    const releer = () => leer({ id: cita.id, venueId: cita.venueId }).catch(() => null)
    const seNego = async (error: AppError, antes = '') => {
      const hoy = await releer()
      const niega = reservationToolError(error)
      const ya = token && hoy && yaHecho(error.code, hoy.cita)
      const seLoQuedo = error.code === DEPOSIT_ALREADY_ANSWERED && hoy?.cita.status === 'NO_SHOW' && hoy.cita.depositStatus === 'FORFEITED'
      const porque = antes + niega.error + (seLoQuedo ? ` ${suDineroSiNoVino(hoy.cita)}` : '')
      return text({ ...(hoy ? comoEsta(hoy) : {}), ...(ya ? { ok: true, ...ya } : { ...niega, error: porque }) })
    }

    let paso: Paso
    try {
      if (cita.changedToReservationId) throw await reservaCambiada(cita.venueId, cita.id)
      paso = await preparar(leida)
    } catch (error) {
      if (!(error instanceof AppError)) throw error
      return seNego(error, token && 'Esta vez no se hizo nada nuevo. ')
    }
    if ('contesta' in paso) return text({ ...estado, ...paso.contesta })

    const { name } = contactoDeLaReserva(cita)
    const startsAtLocal = enSuHora(cita.startsAt, cita)
    const whatHappens = [`Cita ${confirmationCode}${name ? ` de ${name}` : ''}, ${startsAtLocal}.`, ...paso.queSeHace].join(' ')
    const loQueLeyo = { venueId, confirmationCode, ...pedido, whatHappens, huella: huella(leida) }
    const minutos = CONFIRMATION_TTL / 60
    if (!token)
      return text({
        ...estado,
        ok: false,
        requiresConfirmation: true,
        preview: { confirmationCode, name, startsAtLocal, whatHappens },
        message: `${whatHappens} Confirma con el operador y, sólo con su sí, vuelve a llamar con los mismos datos más este confirmationToken (vale ${minutos} minutos).`,
        confirmationToken: issueConfirmation(scope, tool, loQueLeyo),
        expiresInSeconds: CONFIRMATION_TTL,
      })
    if (!validConfirmation(token, scope, tool, loQueLeyo))
      return otraVista(
        `la confirmación venció (dura ${minutos} minutos) o ya no corresponde, porque cambió la cita, su ${palabraDelDeposito(cita)} o lo que pediste`,
      )

    let hecho: Hecho
    try {
      hecho = await paso.hacer()
    } catch (error) {
      if (error instanceof AppError) return seNego(error)
      const hoy = await releer()
      logger.error('[ANTICIPO] Falló por el MCP después del «sí»', { tool, reservationId: cita.id, venueId: cita.venueId, error })
      return text({
        ...(hoy ? comoEsta(hoy) : {}),
        ok: false,
        code: 'OUTCOME_UNKNOWN',
        error: 'No supimos si el cambio quedó. Revisa la ficha de la cita antes de repetirlo.',
      })
    }
    // Ya quedó guardado: si no se puede volver a leer, se contesta sin el estado.
    const despues = await releer()
    return text({ ok: true, ...(despues ? comoEsta(despues) : {}), ...hecho(despues?.cita) })
  }

  server.tool(
    'request_reservation_deposit',
    'Ask a customer for a deposit on a reservation that has none yet (an appointment or a class, booked by the staff or online), in a venue you can access: they pay it online with a link and it is deducted from their bill when their arrival is marked. If they never pay it, the reservation stands: nobody cancels it. action: "request" (needs amount, in pesos; optional sendWhatsApp to send them the link), "remove" (take back a request they have not paid; its link stops working) or "resend" (send the link by WhatsApp again). payUrl in any answer is the link they can pay with now, so a preview is enough to see it without sending anything. Identify the reservation by confirmationCode. It works in TWO STEPS: first call WITHOUT confirmationToken — it WRITES AND SENDS NOTHING and returns in plain words what would happen, plus a confirmationToken valid for 10 minutes; show it to the operator and, ONLY with their yes, call again with the SAME arguments plus that confirmationToken. If the deposit or the appointment changed in between, nothing is done and you must show a new preview. The amount goes from $10 up to what the reservation will charge, and the venue must have online charges connected. It does not apply to deposits paid while booking online. To give the money back or say what happened at the register use answer_reservation_deposit. This WRITES — requires reservations:update. Plan-gated feature (RESERVATIONS): the plan that includes it comes from the current plan offer.',
    {
      ...DE_LA_CITA,
      action: z
        .enum(['request', 'remove', 'resend'])
        .describe('request = ask for it, remove = take the request back, resend = send the link again'),
      amount: z.number().optional().describe('Only for "request": the deposit in PESOS (e.g. 300 or 150.50)'),
      sendWhatsApp: z.boolean().optional().describe('Only for "request": also send them the payment link by WhatsApp. Default false'),
      confirmationToken: TOKEN,
    },
    async ({ action, amount, sendWhatsApp, ...de }) => {
      const manda = action === 'request' && sendWhatsApp === true
      const pedido = { action, amount: action === 'request' ? (amount ?? null) : null, sendWhatsApp: manda }
      const yaHecho: YaHecho = (code, c) => {
        if (action === 'remove' && code === 'DEPOSIT_NOT_REMOVABLE' && !c.depositStatus && !c.depositAmount)
          return { alreadyDone: true, message: `${YA_ESTABA}: la cita no trae un anticipo pedido.` }
        if (action !== 'request' || code !== 'DEPOSIT_ALREADY_REQUESTED' || !loPidioElPersonal(c)) return false
        if (amount === undefined || !c.depositAmount?.equals(amount)) return false
        let resto = 'No aparece que se le haya mandado la liga: pásasela tú.'
        if (c.depositStatus === 'PAID') resto = 'Ya está pagado.'
        else if (c.depositLinkSentAt) resto = 'Se le mandó la liga por WhatsApp.'
        return { alreadyDone: true, message: `${YA_ESTABA}: se le pidió un anticipo de ${enPesos(c.depositAmount)}. ${resto}` }
      }
      return enDosPasos('request_reservation_deposit', 'reservations:update', de, pedido, yaHecho, async ({ cita }) => {
        const a = { venueId: cita.venueId, reservationId: cita.id, staffId }
        /** El anticipo del que habla el «sí»: si al hacerlo ya es otro, no se toca. */
        const ese = { ...a, pedidoEl: cita.depositRequestedAt ?? undefined }
        const { phone } = contactoDeLaReserva(cita)

        if (action === 'remove') {
          const { depositAmount } = await exigirQueSeQuite(a)
          const cuanto = enPesos(depositAmount)
          return {
            queSeHace: [`Se quita el anticipo de ${cuanto} que se le pidió y su liga deja de servir.`],
            hacer: async () => {
              await quitarAnticipo({ ...ese, procedencia: await mcpProvenance(scope) })
              return () => ({ message: `Listo: se quitó el anticipo de ${cuanto} y su liga ya no sirve.` })
            },
          }
        }

        if (action === 'resend') {
          await exigirQueSeMande(a)
          if (!phone)
            throw new BadRequestError('La cita no tiene teléfono: agrégaselo para poder mandarle la liga por WhatsApp.', 'NO_PHONE')
          return {
            queSeHace: [
              `Se le manda otra vez la liga de su anticipo de ${enPesos(cita.depositAmount!)}, ${alTelefono(phone)}.`,
              ...(cita.depositLinkSentAt ? [`La última vez salió el ${enSuHora(cita.depositLinkSentAt, cita)}.`] : []),
            ],
            hacer: async () => {
              const whatsapp = await reenviarLigaDelAnticipo({ ...ese, procedencia: await mcpProvenance(scope) })
              return () => ({
                whatsapp,
                ...(whatsapp === 'SENT'
                  ? { message: 'Listo: se le mandó la liga por WhatsApp.' }
                  : { ok: false, error: 'No se pudo mandar por WhatsApp. Pásale tú la liga o inténtalo otra vez.' }),
              })
            },
          }
        }

        if (amount === undefined)
          return { contesta: { ok: false, needsInput: true, field: 'amount', question: '¿De cuánto es el anticipo, en pesos?' } }
        const importe = requestDepositBodySchema.shape.amount.safeParse(amount)
        if (!importe.success) throw new BadRequestError(importe.error.issues[0].message)
        const pide = { ...a, amount: importe.data }
        await vistaPreviaDePedir(pide)
        const cuanto = enPesos(pide.amount)
        const laLiga = 'aquí sale la liga para que se la pases tú.'
        let aviso = `No se le manda nada: ${laLiga}`
        if (manda) aviso = phone ? `Se le manda la liga ${alTelefono(phone)}.` : `No tiene teléfono, así que no se le manda: ${laLiga}`
        return {
          queSeHace: [`Se le pide un anticipo de ${cuanto}.`, 'Cuando lo pague, al llegar se le descuenta de su cuenta.', aviso],
          hacer: async () => {
            const procedencia = await mcpProvenance(scope)
            const { depositPayUrl: payUrl } = await pedirAnticipo({ ...pide, procedencia })
            const whatsapp = manda ? await mandarLigaDelAnticipo({ ...a, procedencia }) : 'NOT_SENT'
            const resto = whatsapp === 'SENT' ? 'Se le mandó la liga por WhatsApp.' : 'La liga no se le mandó: pásasela tú.'
            return () => ({ whatsapp, payUrl, message: `Listo: se le pidió un anticipo de ${cuanto}. ${resto}` })
          },
        }
      })
    },
  )

  server.tool(
    'answer_reservation_deposit',
    'Say what happened with a deposit that the customer ALREADY PAID online (the staff asked for it, or they paid it while booking) and that nobody has deducted, refunded or kept yet, in a venue you can access. depositDecision.options in any answer lists what can be answered today. answer: "not_charged" = they came and have not been charged yet: marks their arrival and opens their bill with the deposit already deducted (that bill is charged on the tablet or Windows point of sale, or on the payment terminal under «Cuentas por cobrar»; if their terminal does not have that button yet, they charge only what is missing there and answer "charged_remainder"); "charged_remainder" = at the register they were charged only what was missing: the deposit stays with the business (also when the appointment was cancelled after it started, but they did come); "charged_all" = at the register they were charged the full price: their deposit is REFUNDED to their card; "no_show" = they did not come: marks it, and the money stays undecided until someone answers "refund" or "keep"; "keep" = they did not come or the appointment was cancelled, and the business KEEPS the deposit; "refund" = give the deposit back to their card, without answering any of those and without cancelling the appointment, even if the business had already kept it. Ask the operator which one is true; never guess it. Only one answer counts: if someone already answered something else it is refused and says what they answered. Identify the reservation by confirmationCode. It works in TWO STEPS: first call WITHOUT confirmationToken — it WRITES NOTHING and returns in plain words what would happen to the money, plus a confirmationToken valid for 10 minutes; show it to the operator and, ONLY with their yes, call again with the SAME arguments plus that confirmationToken. If the deposit or the appointment changed in between, nothing is done and you must show a new preview. "refund" works any day; "keep", only after a no-show or a cancellation; the other answers, only from the day of the appointment on. This WRITES and can move money — "charged_all", "refund" and "keep" require reservations:cancel, the others reservations:update. Plan-gated feature (RESERVATIONS): the plan that includes it comes from the current plan offer.',
    {
      ...DE_LA_CITA,
      answer: z
        .enum(['not_charged', 'charged_remainder', 'charged_all', 'no_show', 'keep', 'refund'])
        .describe('What happened, as told by the operator'),
      confirmationToken: TOKEN,
    },
    async ({ answer, ...de }) => {
      const permiso = ['charged_all', 'keep', 'refund'].includes(answer) ? 'reservations:cancel' : 'reservations:update'
      const yaHecho: YaHecho = (code, c) =>
        answer === 'refund' &&
        code === 'DEPOSIT_ALREADY_REFUNDED' &&
        // Con `depositSettledAt` fue la respuesta «Le cobramos todo», que no es lo mismo que sólo devolverlo.
        !c.depositSettledAt &&
        yaSePidioDevolver(c, YA_ESTABA)
      return enDosPasos('answer_reservation_deposit', permiso, de, { answer }, yaHecho, async ({ cita, ficha }) => {
        const a = { venueId: cita.venueId, reservationId: cita.id, staffId, source: 'MCP' as const }

        if (answer === 'keep') {
          const { resultado } = await vistaPreviaDeQuedarse(a)
          if (resultado === 'REPETIDA') return { contesta: { ok: true, alreadyDone: true, message: textoDeLaRespuesta('KEPT', cita) } }
          const cuanto = enPesos(cita.depositAmount!)
          return {
            queSeHace: [`El negocio se queda con sus ${cuanto}: no se le devuelven.`, SE_LE_AVISA],
            hacer: async () => {
              await quedarseConElDeposito({ ...a, procedencia: await mcpProvenance(scope) })
              return () => ({
                message: `Listo: el negocio se queda con sus ${cuanto}. Si después se los quieren regresar, ${cita.depositPaidWith ? 'es en el punto de venta, desde su cita' : 'contesta refund'}.`,
              })
            },
          }
        }

        if (answer === 'refund') {
          const { cuentaQueSeCancela } = await vistaPreviaDeDevolver(a)
          const cuanto = enPesos(cita.depositAmount!)
          return {
            queSeHace: [
              cita.depositStatus === 'FORFEITED'
                ? `El negocio se había quedado con sus ${cuanto}: se le regresan a su tarjeta.`
                : `Se le regresan ${cuanto} a su tarjeta.`,
              ...(cuentaQueSeCancela ? [`Su cuenta ${cuentaQueSeCancela}, que ya los descontaba, se cancela.`] : []),
              yaTermino(cita) ? SE_LE_AVISA : 'La cita no se cancela, y lo que cueste se cobra completo en la caja.',
            ],
            hacer: async () => {
              await devolverAnticipo({ ...a, procedencia: await mcpProvenance(scope) })
              return comoVaLaDevolucion(cuanto, 'Listo')
            },
          }
        }

        const la: Respuesta = RESPUESTAS[answer]
        const dicho = await revisarRespuesta(prisma, a, la)
        if (dicho === 'CHARGED_ALL') return { contesta: yaSePidioDevolver(cita, 'Ya contestaron que en la caja le cobraron todo') }
        // hz:0e9fdf20:D4: «No vino» no decide sobre el dinero, así que repetirlo en «No asistió» no cambia nada, aunque siga sin decidirse.
        const yaNoVino = dicho === 'ABIERTA' && cita.status === 'NO_SHOW'
        if (dicho === la || (yaNoVino && la === 'NO_SHOW')) {
          const suDinero = yaNoVino || (la === 'NO_SHOW' && cita.depositStatus === 'FORFEITED') ? ` ${suDineroSiNoVino(cita)}` : ''
          return { contesta: { ok: true, alreadyDone: true, message: textoDeLaRespuesta(la, cita) + suDinero } }
        }
        if (!dicho) throw nadaPorContestar(cita)
        // «Le cobramos sólo lo que faltaba» se puede contestar desde el día de la cita, lo haya pedido el personal o no.
        const seCobraHoy = ficha.depositDecision?.options.includes('CHARGED_REMAINDER')
        if (dicho === 'ABIERTA' && !yaTermino(cita) && !seCobraHoy) throw todaviaNoEsElDia()
        const anticipo = cita.depositAmount!
        const cuanto = enPesos(anticipo)
        // La bitácora del servicio dice qué se marcó; ésta, qué contestó la persona. Las otras dos ya lo dicen solas.
        const anotar = (mas: { orderError?: string } = {}) =>
          auditMcpWrite(scope, {
            action: 'RESERVATION_DEPOSIT_ANSWERED',
            entity: 'Reservation',
            entityId: cita.id,
            venueId: cita.venueId,
            data: { confirmationCode: cita.confirmationCode, answer: la, ...mas },
          })

        if (la === 'NOT_CHARGED') {
          const cmd = { ...a, actor: { type: 'HUMAN' as const, staffId }, answersDepositQuestion: true }
          const { corrige } = await vistaPreviaDeNoCobrado({ ...cmd, now: new Date() })
          const total = await totalDeLaLlegada(prisma, a)
          const descontado = enPesos(total ? Prisma.Decimal.min(anticipo, total) : anticipo)
          return {
            queSeHace: [
              `Todavía no le cobran. ${yaLlego(cita) ? 'Se abre' : 'Se marca su llegada y se abre'} su cuenta con los ${descontado} ya descontados.`,
              ...(corrige ? suLlegada(cita, corrige) : []),
            ],
            hacer: async () => {
              const { orderId, orderError } = await checkInReservationAndOpenOrder({ ...cmd, now: new Date() })
              if (orderError) {
                if (!yaLlego(cita)) await anotar({ orderError })
                return () => ({
                  ok: false,
                  code: orderError,
                  error: `Su llegada quedó marcada, pero su cuenta no quedó lista. No le cobres el total: contesta otra vez lo mismo para abrirla con los ${descontado} ya descontados.`,
                })
              }
              await anotar()
              return () => ({ orderId, message: `Listo: su cuenta quedó abierta con los ${descontado} ya descontados.` })
            },
          }
        }

        if (la === 'CHARGED_REMAINDER') {
          const { corrige } = await vistaPreviaDeCobrado(a)
          return {
            queSeHace: [
              `En la caja ya le cobraron sólo lo que faltaba: sus ${cuanto} se quedan en el negocio y no se le regresa nada.`,
              ...suLlegada(cita, corrige),
              'No se abre ni se cambia ninguna cuenta.',
            ],
            hacer: async () => {
              await cobradoSoloLoQueFaltaba({ ...a, procedencia: await mcpProvenance(scope) })
              return () => ({ message: `Listo: quedó anotado. Sus ${cuanto} se quedan en el negocio.` })
            },
          }
        }

        if (la === 'CHARGED_ALL') {
          const { hizo, cuentaQueSeCancela, corrige } = await vistaPreviaDeDevolver({ ...a, answersDepositQuestion: true })
          const suCuenta = ficha.depositQuestion?.orderWithoutDeposit?.orderNumber
          // Sin su cuenta no se sabe cuánto le cobraron: decir lo que costaría hoy hacía devolver un anticipo que sí se descontó (hz:2eb4740a:D15).
          const pago = suCuenta ? `completa su cuenta ${suCuenta}` : 'completo, sin que se los descontaran'
          let elDinero = [`Se le regresan ${cuanto} a su tarjeta. Sólo si ya pagó ${pago}.`]
          if (hizo === 'LLEGADA')
            elDinero = [
              cita.refundStatus === 'FAILED'
                ? `Ya se había pedido devolverle sus ${cuanto}, pero no salió: contestar esto no lo intenta otra vez.`
                : cita.depositPaidWith
                  ? `Sus ${cuanto} ya se le devolvieron ${COMO_LO_DEJO[cita.depositPaidWith]}: no se le regresa nada más.`
                  : `Sus ${cuanto} ya van de regreso a su tarjeta: no se le regresa nada más.`,
            ]
          return {
            queSeHace: [
              'En la caja ya le cobraron todo.',
              ...elDinero,
              ...(cuentaQueSeCancela ? [`Su cuenta ${cuentaQueSeCancela}, que ya los descontaba, se cancela.`] : []),
              ...suLlegada(cita, corrige),
            ],
            hacer: async () => {
              await devolverAnticipo({ ...a, answersDepositQuestion: true, procedencia: await mcpProvenance(scope) })
              return comoVaLaDevolucion(cuanto, 'Listo')
            },
          }
        }

        // hz:0e9fdf20:D1: la ruta también se niega, pero con el nombre interno del estado.
        if (yaLlego(cita) || cita.status === 'CANCELLED')
          throw new BadRequestError(`No se puede poner que no vino: ${laCitaEsta(cita.status)}.`, 'RESERVATION_INVALID_TRANSITION')
        const suya = politicaConQueReservo(await getReservationSettings(cita.venueId, undefined, true), cita) // hz:2790c379:D2
        const regresaPaquete = suya.creditNoShowRefund && (await creditosDeLaReserva(prisma, a)).size > 0
        return {
          queSeHace: [
            'No vino: la cita se marca como «No se presentó».',
            suDineroSiNoVino(cita),
            ...(regresaPaquete ? ['Se le regresa a su paquete lo que usó en esta cita.'] : []),
          ],
          hacer: async () => {
            await markNoShow(cita.venueId, cita.id, staffId, { answersDepositQuestion: true })
            await anotar()
            return despues => {
              const dinero = despues ? suDineroSiNoVino(despues) : `Revisa en la ficha de la cita qué pasó con sus ${cuanto}.`
              return { message: `Listo: quedó como «No se presentó». ${dinero}` }
            }
          },
        }
      })
    },
  )
}
