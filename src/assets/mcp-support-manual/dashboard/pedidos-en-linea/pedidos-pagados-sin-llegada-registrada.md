---
title: Resolver un pedido pagado en línea que no llegaron a recoger, en el panel
description: Pedidos en línea pagados con la caja apagada que esperan a la clienta o vencieron sin llegada registrada: cuándo tocar «Ya se entregó» o «Reembolsar».
product: dashboard
category: pedidos-en-linea
task: pedidos-pagados-sin-llegada-registrada
requiredPermissions:
  - orders:update
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 1c1d2ad51592f8fc3267e2f4fa8f33ceeb5a0dcf
browserTested: 2026-12-24
keywords:
  - sin llegada registrada
  - pagado sin llegada registrada
  - pagados en espera
  - pagado se prepara al llegar
  - no llegó por su pedido pagado
  - no recogió su pedido pagado
  - pagué y no me lo dan
  - pagó en línea y no vino
  - venció un pedido pagado
  - ya se entregó
  - marcar entregado un pedido pagado
  - devolver pedido pagado
  - reembolsar un pedido que no recogieron
---

## Antes de empezar

Esto sólo pasa si en *Configuración* prendiste *Cobrar con tarjeta aunque no haya nadie en caja*: la clienta paga al pedir y su pedido espera, sin prepararse, hasta que llega y en la terminal o el POS tocan *Ya llegó*. Esos pedidos salen en la *Bandeja*, en «Pagados en espera»; si no hay ninguno, la sección no sale.

- «Pagado · se prepara al llegar» y «Vale hasta …»: todavía puede venir. No hay que hacer nada; si te pide su dinero, toca *Reembolsar*.
- «Pagado · sin llegada registrada» y «Venció …»: pasó su hora y nadie tocó *Ya llegó*. No se devuelve solo, nadie lo prepara y la caja ya no lo puede recibir: lo decides tú aquí.

*Ya se entregó* pide el permiso de actualizar pedidos y *Reembolsar*, el de reembolsar. Sin el permiso no sale ese botón; si no puedes reembolsar, el aviso de arriba dice «Si no lo recogió, pídele a quien pueda reembolsar que lo haga.»

## Pasos

1. En *Ventas* › *Pedidos en línea* › *Bandeja*, busca «Pagados en espera». Si alguno venció, arriba sale «1 pedido pagado venció sin llegada registrada.».
2. En el que dice «Pagado · sin llegada registrada», pregunta a quien estuvo en la caja si la clienta se llevó su pedido.
3. Si sí se lo llevó, toca *Ya se entregó* y confirma con *Sí, ya se entregó*. Se descuenta del inventario; no se manda a cocina ni se mueve dinero.
4. Si no se lo llevó, toca *Reembolsar*, elige *Saldo a favor en <tu negocio>* o *A su tarjeta*, elige el *Motivo* y toca *Reembolsar $…*.
5. Cuando la ventana diga «Ya no queda nada por reembolsar.», ciérrala con la ✕. El pedido ya no sale en «Pagados en espera».

## Problemas frecuentes

- Si la clienta llega después de su hora y dice «pagué y no me lo dan»: su pago sí entró. En la caja sale «Venció: el dueño lo devuelve o lo marca entregado desde el panel. No lo cobres.» No le cobres otra vez. Si se lo vas a dar, avísale tú a quien lo prepara, porque la comanda no sale sola, y después toca *Ya se entregó*; si no, *Reembolsar*.
- Si llega antes de su hora, en la terminal o el POS tocan *Ya llegó*, en «Se prepara al llegar»: sale «Ya está pagado: entrégalo» y ahí se prepara. Si la caja no enseña los pedidos pagados, le falta actualizarse.
- Lo que ella ve: «Pagado · se prepara cuando llegues» y «Vale hasta …» mientras puede venir; «Valía hasta …. Si todavía no lo recoges, revísalo con <tu negocio> con tu folio.» en cuanto pasa la hora, y «Tu pedido venció sin que lo recogieras» con «Pide tu devolución a <tu negocio> con tu folio.» cuando ya venció. Ella no lo puede cancelar ni devolver.
- Si sale «El pedido cambió desde que abriste esta ventana. Revísalo y elige otra vez.», mientras la tenías abierta tocaron *Ya llegó*, venció o alguien más lo resolvió. Lee qué dice ahora antes de reembolsar.
- Si *Ya se entregó* no te deja porque cambió la cuenta o ya se le devolvió algo, revisa el pedido en *Ventas* › *Historial de ventas*.
- Si *Reembolsar* no te deja y tenías el panel abierto desde antes, recarga la página y vuelve a tocarlo.
- Si dice «Reembolsando…», el reembolso va en camino y no salen los botones: no lo repitas. Ya reembolsado, sale en «Últimas 24 horas» con «Reembolsado» y el botón *Ver reembolso*, que sólo enseña a dónde se fue el dinero.
- Si ya lo reembolsaste directo en Stripe, no toques *Ya se entregó*, porque descuenta del inventario: escribe a soporte.
- Si tocaste *Ya se entregó* por error, todavía lo puedes reembolsar: abre la venta en *Ventas* › *Historial de ventas* y toca *Reembolsar*. Sólo se reembolsa el dinero; el pedido se queda como entregado.
- Con *A su tarjeta*, el negocio no recupera la comisión de Stripe de ese cobro.

## Sin internet

El panel necesita internet. Si se corta al confirmar *Sí, ya se entregó*, tócalo otra vez cuando vuelva: no se descuenta dos veces. Si se corta a medio reembolso, sale «No hubo respuesta. Vuelve a intentarlo: no se reembolsa dos veces.»: toca *Reintentar* con lo mismo.
