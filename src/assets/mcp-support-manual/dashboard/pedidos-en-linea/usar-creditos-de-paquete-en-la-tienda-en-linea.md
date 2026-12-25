---
title: La clienta paga con su paquete en la tienda en línea, en el panel
description: Qué hace falta para que un producto de su paquete le salga en $0 en la tienda en línea, qué ve ella, qué cobra la caja y cuándo le regresa su crédito.
product: dashboard
category: pedidos-en-linea
task: usar-creditos-de-paquete-en-la-tienda-en-linea
requiredPermissions:
  - creditPacks:read
  - menu:update
featureCode: ONLINE_ORDERING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: d4297b0fae792acaa0d39590f9f51ea4bfd071cc
keywords:
  - usar mi paquete en la tienda en línea
  - pagado con paquete
  - la tienda le cobró algo que ya tenía en su paquete
  - no le sale su paquete en la tienda
  - reembolsé el pedido y no le regresó su crédito
  - pagarlo aparte
  - no tienes que pagar nada
  - con tu paquete te quedarán
  - cóbralo o cancélalo completo
  - no me deja quitar un producto del pedido en línea
  - pedido en línea en $0
  - no le regresó su crédito al cancelar
  - se le descontó un crédito y no recogió
  - pedir su shake con su paquete
  - tu paquete ya no alcanza para este pedido
  - le cobró los extras aunque tiene paquete
  - no tiene importe que facturar paquete
---

## Antes de empezar

Si la clienta ya compró un paquete que trae un producto (por ejemplo, 10 shakes), al pedirlo en tu tienda en línea ese producto le sale en $0 y se le descuenta un crédito. Va incluido con Pedidos en línea: no cuesta aparte ni tiene interruptor propio. Sirve igual con «No, entran solos» que con «Sí, alguien del personal lo acepta».

Esta guía es para USAR los créditos. Para que la tienda VENDA el paquete, ve la de vender paquetes de clases en la tienda en línea.

## Pasos

1. En *Paquetes de Créditos*, revisa que en *Se puede usar en* esté ese producto exacto, con su *Cantidad*. Otra talla es otro producto: agrégala si también debe entrar.
2. En *Productos* de tu catálogo, abre el producto, prende *Acepta paquetes de créditos* y guarda. Revisa que también esté a la venta en tu tienda en línea.
3. Pídele a la clienta que entre a su cuenta en la tienda y agregue el producto. En su pedido sale en $0 con «Con tu paquete · te quedarán 9».
4. Si prefiere guardar su crédito, toca *Pagarlo aparte*; para volver a usarlo, *Usar mi paquete*. Al pedir se le descuenta el crédito.
5. En la caja, cobra el total: es sólo lo que falta. Si es $0 o dice «Pagado», no se cobra. Si está en «Se prepara al llegar», toca antes *Ya llegó*. Prepáralo y entrégalo; el de la salida de una clase sale solo a su hora.
6. Para ver el movimiento, en *Paquetes de Créditos* › *Transacciones* busca a la clienta: sale *Redimir* con la razón «Pedido en línea» y su folio.

## Qué ve la clienta

- Los extras se pagan: un shake en $0 con proteína de $20 suma $20.
- Si pide 3 y le queda 1, dice «1 con tu paquete · te quedarán 0» y los otros 2 van a su precio.
- Si su paquete cubre todo, sale «No tienes que pagar nada» y no elige forma de pago. En un pedido para la salida de su clase dice «Dile tu folio a la barra al llegar».
- Si pide sin entrar a su cuenta, se le cobra completo. Al entrar, el total se vuelve a calcular y, antes de pedir, le avisa: «Tu paquete cubre parte de tu pedido. Ahora son $20.» o «Tu paquete cubre tu pedido. No tienes que pagar nada.».
- Con varios paquetes, se usa primero el que vence antes.
- «Tu paquete ya no alcanza para este pedido»: usó ese crédito en otro lado o su paquete venció mientras pedía. No se pidió ni se descontó nada: ve el total nuevo y decide si confirma.

## Cuándo regresa el crédito

- Regresa solo si el pedido no se pagó ni quedó cerrado en $0: ella lo cancela, no pasa a pagar y se vence, el negocio lo rechaza o lo cancela, o se cancela la clase para la que lo pidió. En *Transacciones* sale *Reembolso* con «Pedido en línea» y su folio, «: no se pagó».
- También regresa si pagó los extras con tarjeta en línea (con «No, entran solos»), no recibió su pedido y se le devuelve todo: sale «: se devolvió». Si en la caja ya tocaron *Ya llegó*, cuenta como recibido: regrésalo tú con *Ajustar Balance*. Igual con uno para la salida de su clase que pagó en la caja, si se le devuelve completo antes de que se prepare. En los demás pagados en la caja, y con «Sí, alguien del personal lo acepta», devolver el dinero no regresa el crédito: regrésalo tú con *Ajustar Balance*.
- No regresa solo si el pedido ya se entregó. Tampoco si quedó en $0 y ya entró a prepararse o espera la salida de su clase (entró solo, lo aceptaste o tocaste *Ya llegó*): cuenta como pagado, y ni la caja ni ella lo pueden cancelar. Si no pasó por él o ya no lo quiere, el gerente lo regresa con *Ajustar Balance*. El de $0 que sigue en «Se prepara al llegar» sí regresa si se cancela o se vence.
- En el panel, la ventana del reembolso te lo dice antes de confirmar. Si pagó con tarjeta en línea: «Lo que pagó con su paquete regresa solo a su paquete.» o «Lo que pagó con su paquete no regresa solo. Si quieres devolvérselo, usa «Ajustar Balance» en Paquetes de Créditos.». Si pagó en la caja, en *Emitir reembolso* de *Transacciones* sale ese mismo «no regresa solo…», o «Cuando toda la venta quede reembolsada (sin contar la propina) antes de que se prepare, lo que pagó con su paquete regresa solo a su paquete. Si falta una parte, no regresa.». Ojo en *Reembolsos por importe*: con *Incluir propina en el reembolso* marcada, una parte de lo que escribas se va a la propina, y el aviso dice «Cuando toda la venta quede reembolsada, con la propina…». Para que regrese, reembolsa el cobro completo, con su propina, o desmarca la casilla y reembolsa toda la venta; si se pagó en varios cobros, todos. Si lo reembolsas en la tablet o en la terminal, no lo dice: guíate por lo de arriba.
- Para usar *Ajustar Balance*, abre su compra en *Compras* con la flecha (pide permiso para editar paquetes).
- Si ese paquete ya se le reembolsó, su crédito no regresa.

## Problemas frecuentes

- «No le sale su paquete en la tienda»: lo más común es que no entró a su cuenta, o que entró a otra (con otro teléfono). Después revisa los pasos 1 y 2, y en *Compras* que su compra siga en «Activo», no haya vencido y le queden créditos de ese producto. Si el paquete se cambió después de que lo compró, su compra conserva lo que traía.
- Tampoco sale si ese producto es *Ilimitado* en su paquete: lo ilimitado no se usa en la tienda en línea; se canjea en la caja.
- «Este pedido trae algo pagado con paquete: cóbralo o cancélalo completo.»: en la caja no se pueden agregar, quitar, regalar, separar ni juntar productos de ese pedido mientras no se pague, porque su crédito ya se usó. Cóbralo como está o cancélalo completo (su crédito regresa solo) y que lo pida otra vez. Lo que quiera de más, cóbralo en otra venta. Sí puedes ponerle un descuento, mientras no regale ningún producto.
- «No le dio sello ni puntos»: así es por lo que pagó con su paquete. Los puntos cuentan sólo lo que pagó en ese pedido; si quedó en $0, no da sello, y si pagó un extra sí puede darlo.
- Factura: sólo se factura lo que se cobró en ese pedido, como los extras. Si todo quedó en $0, sale «Esta venta no tiene importe que facturar: todos sus productos son cortesía, tienen descuento completo o se pagaron con un paquete.»: ese producto ya se cobró al comprar el paquete.
- El producto sí baja de tu inventario y sale en la comanda, aunque el pedido esté en $0. Si estaba en «Se prepara al llegar», sólo al tocar *Ya llegó*: si se lo das sin tocarlo, no baja y, al vencer, su crédito le regresa aunque ya se lo hayas dado. Uno que dice «Pagado» no se vence así: espera en «Pagados en espera» del panel hasta que lo reembolses (su crédito regresa) o, sólo cuando ya venció, toques *Ya se entregó* (baja del inventario y no regresa).
- En la terminal, la nota «Pagado con paquete» sale al abrir el folio, en «Por pagar» o «Por entregar»; en «Se prepara al llegar» no sale. Lo cubierto va en $0 y, si lleva un extra, en lo que cuesta el extra.
