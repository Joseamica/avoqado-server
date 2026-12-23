---
title: Canjear un crédito o una clase de un paquete en el POS Windows
description: Descuenta una clase, sesión o producto ya pagado del paquete de un cliente, desde su ficha o desde Cobrar, en el POS Windows.
product: windows
category: clientes
task: canjear-credito
requiredPermissions:
  - customers:read
  - creditPacks:read
  - creditPacks:redeem
versionMin: 2.25.41
sourceRepo: avoqado-android
sourceRef: 3084d8d1ac720a4e1c683d951f3b0c080b12c6e3
keywords:
  - canjear crédito
  - canjear una clase
  - usar una clase del paquete
  - descontar una sesión
  - membresías del cliente
  - paquete de clases
  - no supimos si quedó
  - me pregunta si es otro
  - ya descontó 1 a las
  - su reserva ya descontó
  - canjear sale en gris
  - se descontó dos veces
---

## Antes de empezar

El cliente necesita un paquete activo con créditos; sale en *Membresías*. *Canjear* descuenta 1. Si el cliente reservó y pagó su clase con el paquete, la reserva ya usó su crédito: no lo canjees otra vez. Si *Clientes* no sale en *Más*, lo escondieron en *Personalizar menú* de esta computadora.

## Pasos

1. En *Más*, toca *Clientes* y toca al cliente. También puedes hacerlo en *Cobrar*: agrega al cliente a la venta y su tarjeta *Membresías* sale en el carrito.
2. En *Membresías*, busca el producto o la clase y toca *Canjear*.
3. Revisa «Se descontará 1 de…» y toca *Canjear*. Cuando queda, la ventana se cierra sola y el saldo sale con 1 menos. En un *Ilimitado* dice «Se registrará 1 uso…».

## Problemas frecuentes

- Si *Canjear* sale en gris, ya no quedan créditos, otro canje va en camino o tu puesto no tiene el permiso *Canjear una sesión del paquete*, que se activa en el panel.
- Si sale «Tu puesto no tiene permiso para ver las membresías.», pide que te activen en el panel *Ver paquetes y créditos del cliente*.
- Si en la ficha sale «Sin paquetes activos», el paquete ya venció, ya se acabó o se compró en otra sucursal.
- Si el paquete sirve para varias clases, en *Membresías* sale un solo renglón con sus nombres («Hatha o Yin»); con cuatro o más dice, por ejemplo, «Ashtanga, Hatha y 4 más». Canjea ahí para cualquiera de ellas: todas gastan del mismo total. La lista completa sale en la cuenta del cliente, en tu página de reservas («Sirve para …»): son las que compró, menos las que hoy no aceptan paquetes. En el panel, quien puede editar paquetes ve la de hoy en *Paquetes de Créditos*, ⋯ › *Editar*; si lo cambiaron después de la compra, el cliente conserva las que compró.
- En las versiones más nuevas puede salir «¿Es otro?» («Lupita ya descontó 1 de Yoga a las 9:55 a.m. Quedan 4.»): a ese cliente ya se le registró uno en las últimas 12 horas, en esta caja, en otra o en el panel. No se descontó nada. Si es el mismo, toca *No, ya quedó*. Si de verdad es otro (dos clases el mismo día, o mamá e hija con el mismo paquete), toca *Sí, canjear otro*. Si dice «Fue en otro de sus paquetes.», el anterior salió de otro paquete de ese cliente. Si dice «Antes ya se habían descontado 2 más.», antes de ése hubo otros 2 a mano. Si dice «Su reserva de Yoga de hoy a las 10:00 a.m. ya descontó 1.» (o «Sus 2 reservas de Yoga de hoy ya descontaron 2.»), el crédito se descontó solo al reservar: si viene a una clase que ya reservó, toca *No, ya quedó*. Por una reserva de otro día no pregunta.
- Un canje no se deshace en el POS. Si te equivocaste, un gerente lo corrige en el panel, en *Paquetes de Créditos*, *Compras*, con *Ajustar Balance*; también si era su último crédito, mientras el paquete no haya vencido. Un *Ilimitado* no se ajusta.

## Sin internet

- Si sale «Sin conexión: para canjear necesitas internet.», no se descontó nada: canjea cuando regrese la red.
- Si sale «No supimos si quedó…», no llegó la respuesta, casi siempre por el internet. Toca *Canjear* otra vez en esa misma ventana: si ya se descontó, no se descuenta otra vez.
- Si la ventana ya se cerró y no sabes si quedó, no lo repitas todavía. En versiones anteriores se cierra al tocar *Canjear* aunque falle el internet, y el saldo en pantalla puede ser el de antes. Con internet, sal de *Clientes*, vuelve a entrar y abre su ficha: si ya le queda 1 menos, sí quedó; si le quedan los mismos, canjéalo. Si ese servicio ya no sale en *Membresías*, casi siempre era su último crédito y ya se descontó. Si tienes duda, o si es *Ilimitado*, un gerente lo confirma en el panel, en *Paquetes de Créditos*, *Transacciones*.
