---
title: Vender paquetes de clases en la tienda en línea en el panel
description: Qué necesita un paquete para salir en la tienda en «No, entran solos», cómo lo pide y paga la clienta en la caja, cuándo le llegan sus clases y qué hacer si no.
product: dashboard
category: pedidos-en-linea
task: vender-paquetes-en-la-tienda-en-linea
requiredPermissions:
  - creditPacks:update
featureCode: ONLINE_ORDERING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: ad3ec0ec118b08e588b34d3366bc034a3bc44ce0
keywords:
  - vender paquetes en la tienda en línea
  - mi paquete no sale en la tienda
  - no aparece el paquete en la tienda
  - no sale la sección Paquetes
  - este pedido trae un paquete se paga en la caja
  - esta tienda todavía no vende paquetes
  - para comprar un paquete entra a tu cuenta
  - compré un paquete en la tienda y no me aparecen mis clases
  - la clienta pagó el paquete y no tiene sus clases
  - no le llegaron las clases
  - clases sin entregar
  - no puedo pagar el paquete con tarjeta en línea
  - un pedido con paquete no se guarda para después
  - pedir y pagar al llegar con paquete
---

## Antes de empezar

Los paquetes de clases salen en la tienda en línea sólo cuando el negocio eligió «No, entran solos» en *Ventas* › *Pedidos en línea* › *Configuración*. Con «Sí, alguien del personal lo acepta», la sección «Paquetes» no sale (y un carrito viejo con paquete dice «Esta tienda todavía no vende paquetes.»). Necesitas el plan que incluye Pedidos en línea y el permiso de editar paquetes.

Un paquete se paga siempre en la caja: la clienta pide en la tienda y paga en la caja. No se paga con tarjeta en línea ni con «Pedir y pagar al llegar». No se le puede dar descuento, cortesía ni precio a mano, ni el cupón o los puntos le restan: se cobra a su precio.

## Pasos

1. En *Ventas* › *Pedidos en línea* › *Configuración*, elige *No, entran solos* y toca *Guardar*: sólo en ese modo se venden paquetes.
2. En *Paquetes de Créditos*, deja el paquete activo, con precio mayor a $0 y sin *Máximo por Cliente*; si trae un producto *Ilimitado*, ponle *Días de Validez*.
3. Revisa que todos los productos del paquete tengan la misma clave del SAT, la misma unidad y el mismo IVA (16 %, 0 %, exento o no objeto; el 8 % no sirve).
4. Abre la tienda: al final de la carta sale «Paquetes» con tu paquete, su precio y, si aplica, «$… por sesión».
5. La clienta paga en la caja con su nombre. Terminal: *Pedidos por pagar* en el inicio, su folio, *Cobrar $…*. POS: *Más* › *Pedidos en línea* › «Por pagar» › *Cobrar*. Al quedar pagado, entran sus clases.

## Qué ve la clienta

- Toca el paquete para agregarlo: sale «En tu pedido». Si no ha entrado a su cuenta, la tienda la lleva a «Entrar» y vuelve a su pedido con el paquete adentro.
- En su pedido sale «Este pedido trae un paquete: se paga en la caja.». Toca *Pedir* y lleva su folio a la caja.
- Un mismo paquete entra una sola vez en el pedido («Este paquete ya está en tu carrito.»).
- La tienda le dice «Pagas en caja: tarjeta o efectivo.» y «Con tu nombre te encuentran en caja y te entregan tu pedido.».
- Si no paga a los 30 minutos o al cierre del horario, lo que pase primero, el pedido se cancela solo y no recibe clases.

## Problemas frecuentes

- «Mi paquete no sale en la tienda»: revisa los pasos 1 a 3. Es lo más común cuando el paquete tiene *Máximo por Cliente* o sus productos traen distinta clave del SAT, unidad o IVA; esos paquetes se siguen vendiendo en la cuenta de la clienta.
- «Para comprar un paquete, entra a tu cuenta.»: la clienta tiene que entrar a su cuenta antes de pedirlo.
- «Un pedido con paquete no se guarda para después: pídelo ahora y paga en la caja.»: con la tienda en «Pedir y pagar al llegar» el paquete no se agrega. Que lo pida con la tienda abierta o lo compre en la caja.
- «Este paquete ya no está a la venta.»: lo desactivaron o cambió algo de su ficha; revisa el paso 2.
- «Compré un paquete en la tienda y no me aparecen mis clases»: primero revisa que su pedido esté pagado completo en la caja; las clases entran cuando queda pagado, y con un abono parcial no entran todavía. En *Paquetes de Créditos* › *Compras* ya debe salir su compra.
- Si el pedido ya está pagado completo y en su venta el renglón del paquete dice «Clases sin entregar» («Este paquete ya se pagó, pero algo del folio no cuadra (un descuento, dinero devuelto o la clienta). Se vuelve a revisar solo cada noche. Si ya no se va a entregar, usa «Devolver paquete» o «Retirar el paquete».»), no hagas nada si quieres que las reciba: se vuelve a revisar cada noche y las entrega sola en cuanto se arregla la causa (por ejemplo, si el dinero regresa al folio). Si la causa es un descuento en el renglón, no cambia sola.
- *Devolver paquete* (devuelve el dinero a la clienta) y *Retirar el paquete* (no devuelve nada) terminan ese caso sin dar clases. Úsalos sólo si la clienta ya no quiere el paquete: quien paga y quiere sus clases no debe pasar por *Retirar el paquete*, porque se las quita para siempre.
- Si el negocio quiere darle las clases de todos modos, se las vende en *Cobrar* del POS (ANDROID o WINDOWS), donde los paquetes salen como mosaico junto a los productos, como cualquier paquete del mostrador. Antes devuelve su dinero del folio con *Devolver paquete*, para no cobrárselo dos veces.
- Si en la venta sale «Paquete sin respaldo · folio …», la terminal ya devolvió dinero del folio: en esa venta, *Retirar el paquete* (no devuelve dinero; quita las clases) o *El negocio absorbe $…* (deja sus clases a la clienta).
- Para devolverle el dinero a la clienta, abre la venta en *Ventas* › *Historial de ventas* y toca *Devolver paquete* en el renglón del paquete; pide los permisos «Realizar reembolsos» y «Eliminar paquetes y reembolsar compras».
