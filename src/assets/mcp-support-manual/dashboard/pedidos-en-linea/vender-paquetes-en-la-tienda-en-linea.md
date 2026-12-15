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
  - paquete por entregar
  - no puedo pagar el paquete con tarjeta en línea
  - un pedido con paquete no se guarda para después
  - pedir y pagar al llegar con paquete
---

## Antes de empezar

Los paquetes de clases salen en la tienda en línea sólo cuando el negocio eligió «No, entran solos» en *Ventas* › *Pedidos en línea* › *Configuración*. Con «Sí, alguien del personal lo acepta», la sección «Paquetes» no sale (y un carrito viejo con paquete dice «Esta tienda todavía no vende paquetes.»). Necesitas el plan que incluye Pedidos en línea y el permiso de editar paquetes.

Un paquete se paga siempre en la caja: la clienta pide en la tienda y paga en la terminal o el POS. No se paga con tarjeta en línea ni con «Pedir y pagar al llegar». No se le puede dar descuento, cortesía ni precio a mano, ni el cupón o los puntos le restan: se cobra a su precio.

## Pasos

1. En *Ventas* › *Pedidos en línea* › *Configuración*, elige *No, entran solos* y toca *Guardar*: sólo en ese modo se venden paquetes.
2. En *Paquetes de Créditos*, deja el paquete activo, con precio mayor a $0 y sin *Máximo por Cliente*; si trae un producto *Ilimitado*, ponle *Días de Validez*.
3. Revisa que todos los productos del paquete tengan la misma clave del SAT, la misma unidad y el mismo IVA (16 %, 0 %, exento o no objeto; el 8 % no sirve).
4. Abre la tienda: al final de la carta sale «Paquetes» con tu paquete, su precio y, si aplica, «$… por sesión».
5. Cuando la clienta pida, cóbralo completo en *Pedidos por pagar* de la terminal o en «Por pagar» del POS. Al quedar pagado, las clases entran a su cuenta.

## Qué ve la clienta

- Toca el paquete para agregarlo: sale «En tu pedido». Si no ha entrado a su cuenta, la tienda la lleva a «Entrar» y vuelve a su pedido con el paquete adentro.
- En su pedido sale «Este pedido trae un paquete: se paga en la caja.». Toca *Pedir* y lleva su folio a la caja.
- Un mismo paquete entra una sola vez en el pedido («Este paquete ya está en tu carrito.»).
- Si no paga en 30 minutos, el pedido se cancela solo y no recibe clases.

## Problemas frecuentes

- «Mi paquete no sale en la tienda»: revisa los pasos 1 a 3. Es lo más común cuando el paquete tiene *Máximo por Cliente* o sus productos traen distinta clave del SAT, unidad o IVA; esos paquetes se siguen vendiendo en la cuenta de la clienta.
- «Para comprar un paquete, entra a tu cuenta.»: la clienta tiene que entrar con WhatsApp, correo o Google antes de pedirlo.
- «Un pedido con paquete no se guarda para después: pídelo ahora y paga en la caja.»: con la tienda en «Pedir y pagar al llegar» el paquete no se agrega. Que lo pida con la tienda abierta o lo compre en la caja.
- «Este paquete ya no está a la venta.»: lo desactivaron o cambió algo de su ficha; revisa el paso 2.
- «Pagó el paquete y no tiene sus clases»: las clases entran cuando el pedido queda pagado completo. Con un abono parcial no entran todavía. Revisa en *Paquetes de Créditos* › *Compras* si ya sale su compra con «Tienda · folio …».
- Si el pedido ya está pagado completo y la compra no sale, el paquete quedó retenido (por ejemplo, porque se devolvió dinero del folio antes de entregar, o porque el renglón trae un descuento). Avoqado lo ve como el caso «Paquete por entregar»: avisa a Soporte con el folio. La entrega se vuelve a intentar sola cada noche.
- «No me sale la compra, pero la clienta ya devolvió su tarjeta»: si la terminal devolvió dinero del folio, sigue la guía de retirar un paquete devuelto en la terminal.
- Para devolverle el dinero a la clienta, sigue la guía de devolver un paquete comprado en la tienda.
