---
title: Devolver un paquete comprado en la tienda en línea en el panel
description: Devuelve el dinero de un paquete de clases que la clienta pidió en la tienda y pagó en la caja, con «Devolver paquete» y «Devolver más», desde su venta.
product: dashboard
category: reembolsos
task: devolver-paquete-comprado-en-la-tienda
requiredPermissions:
  - payments:refund
  - creditPacks:delete
  - orders:read
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 0171663fb58189c1e215345361e27713fc1a869d
browserTested: 2026-12-15
keywords:
  - la clienta quiere que le devuelva el paquete
  - devolver paquete
  - devolver un paquete de clases
  - reembolsar paquete de la tienda
  - no me deja devolver el paquete
  - me salió que se devuelve desde el panel
  - no me sale Devolver paquete
  - devolver más
  - pagó el paquete con dos formas de pago
  - devolver clases que no usó
  - cuánto devuelvo de un paquete usado
  - hace falta el permiso de reembolsar compras de paquetes
  - esta compra se pagó en el folio
  - este negocio vende paquetes en la tienda
---

## Antes de empezar

Esto es para un paquete que la clienta pidió en la tienda en línea y pagó en la caja: en su venta, el renglón dice «Paquete». El dinero de ese paquete queda apartado: sólo se devuelve aquí, no desde *Transacciones*. En *Compras* no trae «Reembolsar»: trae *Devolver desde la venta*, que te lleva a ella.

Necesitas dos permisos a la vez: «Realizar reembolsos» y «Eliminar paquetes y reembolsar compras». De fábrica los traen gerente, administrador y dueño; el cajero no. Si te falta alguno, el renglón dice «Para devolver un paquete hace falta el permiso de reembolsar compras de paquetes» y no sale *Devolver paquete*. Con sólo «Eliminar paquetes y reembolsar compras» sale, además de esa nota, *Retirar el paquete*, que no devuelve dinero: sólo quita las clases.

Para abrir la venta necesitas «Ver pedidos». Sin él no salen *Historial de ventas* ni *Ir a la venta*, y en *Compras* no abren «Tienda · folio …» ni *Devolver desde la venta*: pídeselo al dueño o a un administrador.

Para ver los cobros del paquete también necesitas «Ver pagos y transacciones»; sin él sale «Te falta el permiso «Ver pagos y transacciones» para ver los cobros de este paquete.».

## Pasos

1. Abre la venta del paquete en *Ventas* › *Historial de ventas* (o en *Paquetes de Créditos* › *Compras*, con la liga «Tienda · folio …»).
2. En el renglón del paquete toca *Devolver paquete*. Arriba dice «Ya usó N de N clases» (o «créditos», aquí y en los botones, si el paquete trae algo que no es clase, como citas).
3. En «Del cobro» elige el cobro del que sale el dinero y, si hay varias opciones en «Se devuelve a», elige una (por ejemplo *Efectivo de la caja*, *Transferencia* o *Saldo a favor*).
4. Revisa el *Importe a devolver*: viene el sugerido («sugerido: $… · N de N clases sin usar») o, si es menos, lo que le queda al cobro. Cámbialo si hace falta, sin pasar de lo que le queda al cobro ni al paquete.
5. Toca *Devolver $… y retirar N clases* (o *… y retirar el paquete*); si el dinero no regresa como entró, el botón dice a dónde va. Si sale «Se devolvió el paquete», ya quedó.

## Cuánto se devuelve y qué pasa con sus clases

- El sugerido es lo que pagó por las clases que no ha usado: con un paquete de 10 clases de $1,000 y 3 usadas, sugiere $700.00. Sin usar nada, sugiere el total. Un Ilimitado ya usado o vencido no trae sugerido: escribe tú el importe.
- Al devolver se retiran las clases que le quedaban y la compra queda «Reembolsado»: nunca vuelve a tener clases. Lo que ya usó se queda usado y sus reservas ya hechas no se cancelan solas.
- El botón dice a dónde va el dinero cuando no regresa por el mismo medio: «Devolver $… a saldo a favor y retirar N clases», «… en efectivo …» o «… por transferencia …». Si sólo dice «Devolver $… y retirar N clases», regresa como se cobró.
- Lo que no devuelves se queda con el negocio, igual que al devolver $700 de $1,000 en cualquier venta.
- En *Paquetes de Créditos* › *Compras*, la compra dice «Devuelto por … el …: $…, N clases» («N créditos» si el paquete trae algo que no es clase). Sin el permiso «Ver pagos y transacciones» sale sin el importe. Si se quitó con *Retirar el paquete*, dice «Retirado por … el …: N clases»: ese botón no devuelve dinero. Si además se anotó dinero devuelto de ese paquete, agrega «· Se devolvieron $…».

## Si se pagó con dos formas de pago: «Devolver más»

Se devuelve un cobro por vez. La hoja siempre dice el sugerido completo («sugerido: $… · N de N clases sin usar»), aunque el importe que trae escrito sea menor porque a ese cobro no le alcanza. Si el importe pasa de lo que le queda al cobro elegido, la hoja lo baja y dice «De este cobro salen hasta $400. Lo demás lo puedes devolver después con «Devolver más» desde otro cobro».

Después el renglón dice «Retirado · devuelto $400 de $1,000» y trae *Devolver más*: elige el otro cobro, revisa el importe y toca *Devolver $…*. Ya no retira clases otra vez. Viene lo que falta de lo sugerido («sugerido: $…, lo que falta»), no todo lo que le queda al paquete, y ya descontado lo que la terminal haya devuelto por importe después de retirarlo; si ya se devolvió todo lo sugerido, viene vacío: escribe un importe sólo si el negocio quiere devolver también lo de clases ya usadas.

*Devolver más* sólo sale si el paquete lo retiró *Devolver paquete* y todavía le queda algo por devolver. Si se retiró con *Retirar el paquete* (que no mueve dinero) o con *Ya se devolvió por fuera*, no sale *Devolver más*: el dinero ya había salido por otro lado. Si dice «Después de retirar el paquete se devolvieron $… de este folio: si eran de este paquete, no los devuelvas otra vez», no repitas esa devolución.

## Problemas frecuentes

- Si el paquete se pagó con tarjeta en la terminal, sale «Este paquete se pagó con tarjeta: devuélvelo en la terminal con la tarjeta de la clienta y luego toca «Retirar el paquete» en el folio». Sigue la guía de retirar un paquete devuelto en la terminal. La hoja no trae ningún destino elegido («Elige a dónde se devuelve»): si eliges *Saldo a favor*, el dinero no regresa a la tarjeta, se queda como saldo de la clienta en el negocio. Si la terminal ya no lo deja (pasó el corte), devuélvelo a saldo a favor, o pide la devolución a Soporte del procesador y anótala con *Ya se devolvió por fuera*.
- Si sale «Este cobro con tarjeta no se hizo en una terminal de Avoqado: devuélvelo donde se cobró y regístralo con «Ya se devolvió por fuera»», devuélvelo donde se cobró y anótalo con esa opción.
- «No tienes permiso para esto. Pídeselo a quien administra el negocio.»: te falta uno de los dos permisos, o te lo quitaron mientras tenías la hoja abierta.
- «Este paquete ya se devolvió.»: ya se retiró. Sólo queda *Devolver más* si le falta dinero por devolver.
- «La clienta acaba de usar el paquete: revisa el importe.»: cambiaron sus clases mientras tenías la hoja abierta. Revisa el importe que sale ahora y vuelve a tocar.
- «Mientras capturabas se registró otra devolución: revísala.»: otra persona o la terminal devolvió algo de este folio. Revisa la lista antes de devolver.
- «A este paquete sólo le quedan $… por devolver.»: el importe pasa de lo que le queda al paquete; baja el importe.
- «Ya salió dinero de este paquete: resuélvelo en el caso del folio.»: la terminal devolvió dinero de este folio, o alguien lo anotó con *Ya se devolvió por fuera*, y ya no alcanza para el paquete. La venta trae el aviso «Paquete sin respaldo», con cada devolución, y se resuelve ahí (guía de retirar un paquete devuelto en la terminal). Después vuelve a devolver.
- «Esta devolución le quitaría su dinero a otro paquete de este folio. Ahora puedes devolver hasta $…; para devolver más, retira antes el otro paquete.»: el folio trae dos paquetes y lo que pides dejaría sin dinero al otro. Devuelve a lo más el importe que dice (si dice $0.00, por ahora nada), o usa *Retirar el paquete* en el otro si la clienta ya no lo va a usar.
- «Te falta el permiso para devolver efectivo de la caja» o «Para devolver en efectivo necesitas el permiso «Reembolsar en efectivo un cobro que no fue en efectivo».»: ese destino pide otro permiso; elige otro destino o pídelo a un gerente.
- «Este cobro no se devuelve así: vuelve a abrir «Devolver paquete» y elige uno de sus destinos.»: cierra la hoja, ábrela otra vez y elige uno de los destinos que ofrece.
- «Este paquete se pagó con tarjeta: devuélvelo en la terminal con la tarjeta de la clienta y luego toca «Retirar el paquete» en el folio.»: Avoqado no devuelve a una tarjeta de la terminal; hazlo en la terminal y retira el paquete.
- «A los cobros de este paquete ya no les queda nada por devolver.»: no hay dinero por devolver en ningún cobro.
- «Este paquete todavía no se paga: si ya no lo quiere, quítalo del folio antes de cobrar.»: la venta no está pagada completa y no hay clases ni dinero apartado; quita el paquete de la venta.
- «Este paquete no tiene clienta: agrega la clienta al folio y vuelve a intentar.»: ponle cliente a la venta.
- Si en *Compras* sale «Esta compra se pagó en el folio …: devuélvela con «Devolver paquete».», abre la venta con *Devolver desde la venta* o con la liga «Tienda · folio …» y sigue estos pasos.
- En *Transacciones*, *Reembolsos por importe* sólo deja devolver lo que no es del paquete: el máximo ya viene topado y dice «Lo del paquete se devuelve en la venta, con «Devolver paquete»», con la liga *Ir a la venta*. Ábrela y usa estos pasos.
- Si en el POS sale «Lo del paquete se devuelve desde el panel, con «Devolver paquete». Si ya le devolviste el dinero, regístralo ahí con «Ya se devolvió por fuera».», usa estos pasos. Si sale «Este negocio vende paquetes en la tienda: las devoluciones se hacen desde su venta.», abre la venta y devuelve desde ahí.
- Si el renglón del paquete trae el aviso «Paquete sin entregar» (el paquete ya se pagó, pero algo del folio no cuadra: un descuento o dinero devuelto), la clienta todavía no tiene sus clases. Se revisa cada noche y se entrega sólo si desaparece la causa; si el motivo fue dinero devuelto, *El negocio absorbe $…* (en «Paquete sin respaldo») la entrega en ese momento, salvo que el renglón traiga descuento. *Devolver paquete* (devuelve el dinero) y *Retirar el paquete* (no devuelve nada) lo terminan sin dar clases: úsalos sólo si ya no se las van a dar. En esa hoja no sale «Ya usó…» y el botón dice *Devolver $… y retirar el paquete*.
- «El paquete no se cambia: devuélvelo con «Devolver paquete».»: un paquete no entra en un cambio de producto.
- Si sale «No supimos si se guardó. Si lo intentas otra vez en esta misma ventana, no se duplica; si la cierras, revisa el folio antes de repetirlo.», reintenta en la misma ventana; si la cerraste, abre la venta y mira si el renglón ya dice «Retirado» antes de repetir.
