/**
 * hz:27d2f010:D1 — La llave única de la base (venueId, pin) también cuenta las fichas apagadas, pero «Equipo» sólo buscaba el PIN
 * entre las prendidas: ponerle a alguien el PIN de una persona apagada, o dos personas el mismo a la vez, daba un 500 genérico.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { updateTeamMember } from '@/services/dashboard/team.dashboard.service'

const VENUE = 'cvenue000000000000000000a'
const OCUPADO = 'PIN no disponible. Por favor, elige otro diferente.'

const ficha = (id: string, pin: string, active = true) => ({
  id,
  staffId: `st-${id}`,
  venueId: VENUE,
  role: StaffRole.WAITER,
  active,
  pin,
  startDate: new Date('2026-01-01T00:00:00.000Z'),
  endDate: null,
  staff: { id: `st-${id}`, firstName: id, lastName: 'Prueba', email: `${id}@example.test`, active: true },
  permissionSet: null,
})
const ANA = ficha('ana', '1111')
const BETO = ficha('beto', '4567', false)

/** Contesta como la base: respeta cada filtro del `where`, también `active`. */
const buscar = ({ where }: any) =>
  [ANA, BETO].find(
    f =>
      (where.id === undefined || (typeof where.id === 'string' ? f.id === where.id : f.id !== where.id.not)) &&
      (where.pin === undefined || f.pin === where.pin) &&
      (where.active === undefined || f.active === where.active),
  ) ?? null

const choque = (target: unknown) => Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target } })
const ponerPin = (pin: string) =>
  updateTeamMember(VENUE, ANA.id, { pin, performedBy: 'st-duena', callerRole: StaffRole.OWNER } as any).catch(e => e)

beforeEach(() => {
  prismaMock.staffVenue.findFirst.mockReset()
  prismaMock.staffVenue.findFirst.mockImplementation((async (args: any) => buscar(args)) as any)
  prismaMock.staffVenue.update.mockReset()
  prismaMock.staffVenue.update.mockImplementation((async ({ data }: any) => ({ ...ANA, ...data })) as any)
})

describe('Equipo: un PIN ocupado se avisa, no truena', () => {
  it('🔴 el PIN de una persona apagada: 400 con el texto de siempre y sin escribir', async () => {
    const err = await ponerPin(BETO.pin)
    expect(err).toBeInstanceOf(BadRequestError)
    expect([err.statusCode, err.message]).toEqual([400, OCUPADO])
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it.each([
    ['las columnas', ['venueId', 'pin']],
    ['el nombre del índice', 'StaffVenue_venueId_pin_key'],
  ])('🔴 otra persona ganó ese PIN entre revisar y guardar (la base contesta con %s): el mismo 400', async (_, target) => {
    prismaMock.staffVenue.update.mockRejectedValue(choque(target))
    const err = await ponerPin('7391')
    expect(err).toBeInstanceOf(BadRequestError)
    expect([err.statusCode, err.message]).toEqual([400, OCUPADO])
  })

  describe('regresión', () => {
    it('un choque de otra llave no se disfraza de PIN ocupado', async () => {
      const otro = choque(['staffId', 'venueId'])
      prismaMock.staffVenue.update.mockRejectedValue(otro)
      expect(await ponerPin('7391')).toBe(otro)
    })

    it('un PIN libre se guarda, y volver a mandar el propio también', async () => {
      for (const pin of ['7391', ANA.pin]) {
        expect(await ponerPin(pin)).toMatchObject({ id: ANA.id })
        expect(prismaMock.staffVenue.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: { pin } }))
      }
    })
  })
})
