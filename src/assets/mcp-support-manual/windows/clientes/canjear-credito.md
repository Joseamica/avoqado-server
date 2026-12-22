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
sourceRef: 010485d71ec0005678991607503cd5645ffa0678
keywords:
  - canjear crédito
  - canjear una clase
  - usar una clase del paquete
  - descontar una sesión
  - membresías del cliente
  - paquete de clases
  - el último canje quedó sin confirmar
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
- Un canje no se deshace en el POS. Si te equivocaste y al paquete todavía le quedan créditos, un gerente lo corrige en el panel, en *Paquetes de Créditos*, *Compras*, con *Ajustar Balance*. Un *Ilimitado* no se ajusta.

## Sin internet

- Si sale «Sin conexión: para canjear necesitas internet.», no se descontó nada: canjea cuando regrese la red.
- Si sale «El último canje quedó sin confirmar…», el internet falló justo al canjear. Toca *Canjear* otra vez para terminarlo: no se descuenta dos veces. Puedes cerrar la ventana y hacerlo después desde esta computadora, sin cerrar el POS; si lo cerraste, revisa cuántos quedan antes de repetirlo. Si el cliente va a usar otro crédito, primero termina ése y luego canjea el siguiente.
- En versiones anteriores la ventana se cerraba al tocar *Canjear* aunque fallara el internet: revisa cuántos quedan antes de repetirlo.
