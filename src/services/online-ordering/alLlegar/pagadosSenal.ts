// src/services/online-ordering/alLlegar/pagadosSenal.ts
/**
 * Tarjeta con la caja apagada (hz:be9ff982:D1, Task 3): la caja que sabe mostrar los pedidos PAGADOS que esperan «Ya llegó» lo dice con
 * `x-online-orders-pagados-al-llegar: 1`, además de la cabecera de la fase 1 (`x-online-orders-al-llegar`). Se anota con la misma señal
 * de caja de la fase 1 (`anotarSenalDeCaja` con `pagados: true`) y se lee con `hayCajaCapazDePagados`, ambas en `cajaSignal.service.ts`.
 */
import type { Request } from 'express'
import { ONLINE_ORDERS_AL_LLEGAR_HEADER, ONLINE_ORDERS_PAGADOS_AL_LLEGAR_HEADER } from '../constants'

/** ¿La caja pide los pagados? Las DOS cabeceras en `1`: la nueva sola no cuenta (una caja que no es de la fase 1 no abre guardados). */
export function pideLosPagados(req: Pick<Request, 'header'>): boolean {
  return req.header(ONLINE_ORDERS_AL_LLEGAR_HEADER) === '1' && req.header(ONLINE_ORDERS_PAGADOS_AL_LLEGAR_HEADER) === '1'
}
