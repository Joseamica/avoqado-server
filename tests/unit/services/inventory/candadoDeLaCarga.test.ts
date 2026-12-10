/**
 * «Lotes con importe» (hz:77bc0e80:D41, F1, T9b): el candado de la carga del encendido. Las semillas lo toman en modo compartido y leen
 * la marca; T11 y el rescate lo toman en exclusivo. Aquí, con una transacción falsa, lo que cada función pide a la base y lo que
 * devuelve; que de verdad se esperen o no se estorben lo prueban las integraciones contra Postgres (`lotesConImporte.semillas`).
 */
import type { Prisma } from '@prisma/client'

import { LLAVE_DE_LA_CARGA, leerMarcaConCandadoCompartido, tomarCandadoExclusivoDeLaCarga } from '@/services/inventory/candadoDeLaCarga'

type Tx = Pick<Prisma.TransactionClient, '$queryRaw'>

/** El SQL de una llamada a `$queryRaw` de plantilla: las partes fijas unidas con `?` donde va un parámetro. */
const sql = (llamada: unknown[]) => (llamada[0] as readonly string[]).join('?')
const parametros = (llamada: unknown[]) => llamada.slice(1)

/** Una transacción falsa: la primera consulta es la toma del candado y la segunda, la lectura de la fila. */
function txFalsa(lectura?: Array<{ nivel: string; loadedAt: Date | null }>) {
  const consulta = jest.fn()
  consulta.mockResolvedValueOnce([{ candado: '' }])
  if (lectura) consulta.mockResolvedValueOnce(lectura)
  return { consulta, tx: { $queryRaw: consulta } as unknown as Tx }
}

describe('candado de la carga (T9b)', () => {
  describe('modo compartido: toma el candado y lee la marca de la fila lotes', () => {
    it('primero toma el candado compartido con la llave de la carga y después lee la fila `lotes`', async () => {
      const marca = new Date('2026-12-09T20:00:00.000Z')
      const { consulta, tx } = txFalsa([{ nivel: 'read committed', loadedAt: marca }])

      await expect(leerMarcaConCandadoCompartido(tx)).resolves.toEqual(marca)

      expect(consulta).toHaveBeenCalledTimes(2)
      expect(sql(consulta.mock.calls[0])).toContain('pg_advisory_xact_lock_shared(hashtextextended(')
      expect(sql(consulta.mock.calls[0])).not.toMatch(/pg_advisory_xact_lock\(/)
      expect(parametros(consulta.mock.calls[0])).toEqual([LLAVE_DE_LA_CARGA])
      expect(sql(consulta.mock.calls[1])).toContain(`FROM "ValuationSwitch" WHERE id = 'lotes'`)
    })

    it('la fila existe pero no tiene marca: null (apagado)', async () => {
      const { tx } = txFalsa([{ nivel: 'read committed', loadedAt: null }])
      await expect(leerMarcaConCandadoCompartido(tx)).resolves.toBeNull()
    })

    it('la consulta no regresa fila (base sin la tabla sembrada): null, no un error', async () => {
      const { tx } = txFalsa([])
      await expect(leerMarcaConCandadoCompartido(tx)).resolves.toBeNull()
    })

    it('en otro nivel de aislamiento falla en voz alta: la lectura de después de esperar no vería la carga', async () => {
      const { tx } = txFalsa([{ nivel: 'repeatable read', loadedAt: new Date() }])
      await expect(leerMarcaConCandadoCompartido(tx)).rejects.toThrow(/READ COMMITTED/)
    })
  })

  describe('modo exclusivo: sólo toma el candado (la carga y el rescate son de T11)', () => {
    it('una sola consulta, `pg_advisory_xact_lock` (no el compartido) con la MISMA llave', async () => {
      const { consulta, tx } = txFalsa()

      await tomarCandadoExclusivoDeLaCarga(tx)

      expect(consulta).toHaveBeenCalledTimes(1)
      expect(sql(consulta.mock.calls[0])).toMatch(/pg_advisory_xact_lock\(hashtextextended\(/)
      expect(sql(consulta.mock.calls[0])).not.toContain('_shared')
      expect(parametros(consulta.mock.calls[0])).toEqual([LLAVE_DE_LA_CARGA])
    })
  })

  it('la llave es el texto fijo del plan (una sola, no una por fila)', () => {
    expect(LLAVE_DE_LA_CARGA).toBe('importe-de-lotes:carga')
  })
})
