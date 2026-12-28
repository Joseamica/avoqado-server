---
title: Reembolsar un pedido en línea pagado con tarjeta en el panel
description: Reembolsa un pedido en línea que entró solo y se pagó con tarjeta (al cancelarlo o ya cerrado): a su tarjeta o como saldo a favor, aunque no lo recogiera.
product: dashboard
category: pedidos-en-linea
task: devolver-pedido-pagado-en-linea
requiredPermissions:
  - payments:refund
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 4a30a4bcf321ac07ba1aecbcd6a9111a66cbec54
browserTested: 2026-12-24
keywords:
  - devolver pedido en línea
  - reembolso pedido en línea
  - cancelar pedido pagado
  - me cobraron y no recogí
  - no recogió su pedido
  - no lo recogió
  - la clienta cambió de opinión
  - devolver como saldo a favor
  - devolver a la tarjeta
  - cancelar y devolver
  - la devolución no aparece en el banco
  - reembolsar pedido en línea
  - cancelar y reembolsar
  - reembolsar a la tarjeta
  - devolver pedido pagado
  - reembolsar un pedido que todavía no llega
  - regresa el crédito del paquete al reembolsar
---

## Antes de empezar

Necesitas permiso para reembolsar. Un pedido pagado en línea no se devuelve solo, ni si no lo recogió ni si la clienta cambió de opinión: lo decide el negocio, y la clienta no lo puede cancelar desde su celular. Sólo un pedido ya cobrado tiene algo que devolver: el que una caja abrió, o el que sale en la *Bandeja*, en «Pagados en espera», que se cobró al pedir (sólo pasa con *Cobrar con tarjeta aunque no haya nadie en caja* prendida en *Configuración*). Al que venció porque ninguna caja lo abrió en 10 minutos no se le cobró nada.

En los pedidos que entran solos se devuelve completo, nunca una parte, y tú eliges a dónde:

- *Saldo a favor en <tu negocio>*: «Lo usa al pagar en caja en <tu negocio>; nunca se cambia por efectivo.»
- *A su tarjeta*: «Con tarjeta, el negocio no recupera la comisión de Stripe de este cobro.»

Se devuelve desde el panel: la terminal y el POS no devuelven estos pedidos, y en *Ventas* › *Transacciones* sale «Devuelve este pago desde Pedidos en línea para que regrese a la tarjeta del cliente.».

## Pasos

1. Si no se ha entregado, en *Ventas* › *Pedidos en línea* › *Bandeja*, en «Por entregar» toca *Cancelar y reembolsar*; si sale en «Pagados en espera», toca ahí *Reembolsar*.
2. Si ya se cerró (entregado o «No lo recogió»), abre el pedido en *Ventas* › *Historial de ventas* y toca *Reembolsar*; en las primeras 24 horas también sale en la *Bandeja*, en «Últimas 24 horas».
3. En «Reembolsar el pago · folio …», revisa «Se reembolsa completo: $…». Si dice «Si ya se está preparando, avísale a cocina.», avísale tú: la comanda que ya salió no se recoge sola.
4. En «¿A dónde se reembolsa?», elige *Saldo a favor en <tu negocio>* o *A su tarjeta*.
5. Elige el *Motivo* (*Productos devueltos*, *Cargo accidental*, *Pedido cancelado*, *Cargo fraudulento* u *Otro*) y, si quieres, escribe una *Nota (opcional)*.
6. Toca *Reembolsar $… como saldo a favor* o *Reembolsar $… a la tarjeta*. Si sale «Reembolsado como saldo a favor» o «Reembolsado a la tarjeta», ya quedó. Mientras se procesa dice «Reembolsando…» y luego «Reembolsado».

## Problemas frecuentes

- Si dice «Lo que pagó con su paquete regresa solo a su paquete.», no hagas nada más: el crédito vuelve al terminar el reembolso. Si dice «Lo que pagó con su paquete no regresa solo. Si quieres devolvérselo, usa «Ajustar Balance» en Paquetes de Créditos.», el reembolso sólo devuelve el dinero: el crédito lo regresas tú con *Ajustar Balance* (pide permiso para editar paquetes).
- El que sale en «Pagados en espera», reembolsado antes de que llegue la clienta, dice «No se va a preparar: el pedido se cierra como reembolsado.» y sale de «Pagados en espera». Si en la caja tocaron *Ya llegó* mientras tenías la ventana abierta, sale «El pedido cambió desde que abriste esta ventana. Revísalo y elige otra vez.»
- Si uno de «Pagados en espera» dice «Pagado · sin llegada registrada» y la clienta sí se lo llevó (nadie tocó *Ya llegó*), no lo reembolses: ahí mismo toca *Ya se entregó* y *Sí, ya se entregó*. Se descuenta del inventario y no se mueve dinero.
- Si la clienta dice «me cobraron y no recogí»: al terminar el día el pedido quedó como «No lo recogió», cobrado. Si el negocio decide devolverlo, sigue los pasos desde *Ventas* › *Historial de ventas* con *Reembolsar*.
- Si sale «Stripe está procesando el reembolso», «Enviando a Stripe…» o «El reembolso está en proceso; revisa en un momento», va en camino: no lo repitas.
- Si la clienta dice que la devolución no le aparece en el banco: con «Reembolsado a la tarjeta», Stripe ya la mandó; cuándo la ve depende de su banco.
- Si sale «No hubo respuesta. Vuelve a intentarlo: no se reembolsa dos veces.» o «La respuesta no fue definitiva. Reintenta con lo mismo: no se reembolsa dos veces.», toca *Reintentar*: sólo se puede repetir igual hasta saber qué pasó.
- Si sale «Hubo otro reembolso de este pedido. Revisa la lista antes de reembolsar.», «Hay un reembolso nuevo en la lista. Revísalo antes de reembolsar.» o «Ya hay un reembolso en curso de este pedido; espera a que termine.», revisa «Reembolsos de este pedido» antes de hacer otro.
- Si sale «Se está imprimiendo la comanda; intenta en un momento», espera unos segundos y vuelve a intentarlo.
- Si sale «El saldo a favor no está activo en Avoqado para este negocio. Puedes devolverlo a su tarjeta; no se aplicó nada.» o «Este pedido no tiene un cliente con cuenta: no hay a quién abonarle el saldo a favor. Puedes devolverlo a su tarjeta; no se aplicó nada.», elige *A su tarjeta*.
- Si sale «Este cobro ya tiene un reembolso hecho fuera de Avoqado, directo en Stripe: termínalo desde Stripe. Aquí no se devolvió ni se abonó nada.», alguien ya reembolsó desde Stripe: termínalo ahí.
- Si sale «No pudimos revisar en Stripe si este cobro ya se devolvió por fuera de Avoqado. Intenta de nuevo en un momento; no se aplicó nada.», vuelve a intentarlo en un momento.
- Si sale «El banco no hizo el reembolso; no se anotó nada», no se devolvió nada.
- Si te llega el aviso «Falló un reembolso a tarjeta», tócalo: abre el pedido, y ahí toca el botón de reembolsar. Si el pedido dice «El banco regresó el reembolso: se le debe al cliente» o «El reembolso falló después: reembólsalo por otro medio», en «Reembolsar por otro medio:» toca *Efectivo de la caja* (pide el permiso de reembolsar en efectivo) o *Transferencia*. Mientras no lo registres no se puede hacer otro reembolso de ese pedido: la ventana dice «El banco regresó un reembolso: se le debe al cliente. Registra aquí abajo cómo se lo vas a devolver.». Primero se registra y después se entrega el dinero:
  - Sale «Antes de darle el dinero: ¿registras que le devuelves $… en efectivo de la caja abierta? No se puede deshacer.» (o «Antes de transferir: ¿registras que le transfieres $… al cliente? No se puede deshacer.»). Toca *Sí, registrar*, o *Todavía no* si no quieres seguir.
  - Si sale «Registrado: ahora sí, dale $… al cliente» (o «Registrado: ahora sí, transfiérele $… al cliente»), ahora sí entrégale el dinero o transfiérelo. Antes de ese aviso no le des nada.
  - Si sale «Ya estaba registrada: revisa si ya se le entregó; no se lo des otra vez», alguien ya la registró: no le des el dinero otra vez.
  - Si sale «Este cobro ya tiene $… devueltos directo en Stripe, por fuera de Avoqado: no le des los $… otra vez. Revisa en Stripe si al cliente ya le llegó. Aquí no se pagó ni se registró nada.», no le des nada: ya se le devolvió desde Stripe.
- Si dice «Ya no queda nada por reembolsar.», ya se reembolsó todo; abajo, en «Reembolsos de este pedido», dice a dónde se fue. En los pedidos que entran solos, uno ya reembolsado trae *Ver reembolso* en lugar de *Reembolsar*.
- En los pedidos que sí se aceptan («Sí, alguien del personal lo acepta») el botón es *Reembolsar a la tarjeta*: el dinero sólo regresa a la tarjeta y se puede reembolsar una parte.

## Sin internet

El panel necesita internet. Si se corta a media devolución, sale «No hubo respuesta. Vuelve a intentarlo: no se reembolsa dos veces.»: toca *Reintentar* con lo mismo, que nunca reembolsa dos veces.
