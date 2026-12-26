import { formatInTimeZone } from 'date-fns-tz'

import { minutosDeLaUnion } from '../dashboard/overtime'

interface ChecadaConDescansos {
  clockInTime: Date
  clockOutTime: Date | null
  breaks: Array<{ startTime: Date; endTime: Date | null }>
}

/**
 * Minutos de «Descanso» de una persona en la Auditoría de promotores (hz:47a60776:D6): lo que marcó con el botón, recortado a su
 * turno (abierto = lo que lleva), más lo que salió y volvió EL MISMO DÍA de la tienda. Se une antes de sumar: lo encimado cuenta una
 * vez. Por día, para que un rango dé la suma de sus días y la noche en su casa no salga como descanso.
 */
export function minutosDeDescansoDeLaPersona(checadas: ChecadaConDescansos[], timezone: string, ahora = new Date()): number {
  const porDia = new Map<string, ChecadaConDescansos[]>()
  for (const c of checadas) {
    const dia = formatInTimeZone(c.clockInTime, timezone, 'yyyy-MM-dd')
    porDia.set(dia, [...(porDia.get(dia) ?? []), c])
  }

  let total = 0
  for (const delDia of porDia.values()) {
    delDia.sort((a, b) => a.clockInTime.getTime() - b.clockInTime.getTime())
    const tramos: Array<[number, number]> = []
    delDia.forEach((c, i) => {
      const salida = (c.clockOutTime ?? ahora).getTime()
      for (const b of c.breaks) {
        tramos.push([Math.max(b.startTime.getTime(), c.clockInTime.getTime()), Math.min((b.endTime ?? ahora).getTime(), salida)])
      }
      const siguiente = delDia[i + 1]
      if (c.clockOutTime && siguiente) tramos.push([salida, siguiente.clockInTime.getTime()])
    })
    total += Math.round(minutosDeLaUnion(tramos.filter(([inicio, fin]) => fin > inicio)))
  }
  return total
}
