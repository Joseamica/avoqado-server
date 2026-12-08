/**
 * D1 v9.2 · un solo escritor por caja: quien MUEVE efectivo (cobro, devolución, retiro) toma el candado de la caja como primera
 * sentencia de su transacción, con un tope de espera de 5 s (r2 #7). Si la caja está ocupada más de eso (un cierre lento), responde
 * 503: las apps lo tratan como transitorio y repiten con la misma llave (ANDROID lo encola). Nunca un 409, que ANDROID pinta como
 * rechazo. El tope se restaura después: el resto de la transacción (orden, turno, vales) no lo hereda.
 */
import { ServiceUnavailableError } from '@/errors/AppError'
import { TOPE_CANDADO_DE_LA_CAJA_MS, tomarLaCajaParaMoverEfectivo } from '@/services/shared/shiftLifecycleLock'

const textoDe = (q: unknown) => (Array.isArray(q) ? (q as string[]).join('?') : String((q as { sql?: string })?.sql ?? q))

function txFalso(candado: () => Promise<unknown> = async () => [{ pg_advisory_xact_lock: '' }]) {
  const orden: string[] = []
  const tx = {
    $queryRaw: jest.fn(async (q: unknown, ...valores: unknown[]) => {
      const texto = textoDe(q)
      if (texto.includes("current_setting('lock_timeout')")) {
        orden.push('leer')
        return [{ previo: '0' }]
      }
      if (texto.includes('pg_advisory_xact_lock')) {
        orden.push('candado')
        return candado()
      }
      if (texto.includes('set_config')) {
        orden.push(`restaurar:${valores[0]}`)
        return [{ set_config: valores[0] }]
      }
      return []
    }),
    $executeRawUnsafe: jest.fn(async (sql: string) => {
      orden.push(sql)
      return 0
    }),
  }
  return { tx: tx as any, orden }
}

describe('tomarLaCajaParaMoverEfectivo (D1 v9.2)', () => {
  it('fija el tope de 5 s, toma el candado de la caja de ESA sucursal y restaura el tope previo', async () => {
    const { tx, orden } = txFalso()
    await tomarLaCajaParaMoverEfectivo(tx, 'venue-1')
    expect(TOPE_CANDADO_DE_LA_CAJA_MS).toBe(5_000)
    expect(orden[0]).toBe('leer')
    expect(orden[1]).toMatch(/^SET LOCAL lock_timeout = '\d+ms'$/)
    expect(Number(orden[1].match(/(\d+)ms/)![1])).toBeLessThanOrEqual(5_000)
    expect(orden[2]).toBe('candado')
    expect(orden[3]).toBe('restaurar:0')
    const llamadaDelCandado = tx.$queryRaw.mock.calls.find((c: unknown[]) => textoDe(c[0]).includes('pg_advisory_xact_lock'))
    expect(JSON.stringify(llamadaDelCandado)).toContain('avoqado:shift-lifecycle:v1:venue-1')
  })

  it('si la caja sigue ocupada al vencer el tope, responde 503 CAJA_OCUPADA (transitorio), no 409', async () => {
    const vencido = Object.assign(new Error('canceling statement due to lock timeout'), { code: 'P2010', meta: { code: '55P03' } })
    const { tx } = txFalso(async () => {
      throw vencido
    })
    const error = await tomarLaCajaParaMoverEfectivo(tx, 'venue-1').catch(e => e)
    expect(error).toBeInstanceOf(ServiceUnavailableError)
    expect(error.statusCode).toBe(503)
    expect(error.code).toBe('CAJA_OCUPADA')
  })

  it('otro error de la base sube tal cual', async () => {
    const { tx } = txFalso(async () => {
      throw new Error('se cayó la conexión')
    })
    await expect(tomarLaCajaParaMoverEfectivo(tx, 'venue-1')).rejects.toThrow('se cayó la conexión')
  })
})
