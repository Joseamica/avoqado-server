---
title: Vender una tarjeta de regalo o cobrar con ella en el POS Windows
description: Vende una tarjeta de regalo, consulta su saldo o paga una venta con su saldo desde Cobrar en el POS Windows, cuando el negocio las tiene prendidas.
product: windows
category: tarjetas-de-regalo
task: vender-y-cobrar-tarjeta-de-regalo
requiredPermissions:
  - giftCards:read
money: true
versionMin: 2.25.32
sourceRepo: avoqado-android
sourceRef: 217e15168f44865ee10b37b68ef282215d5f859d
deviceTested: 2026-12-22
keywords:
  - tarjeta de regalo
  - vender tarjeta de regalo
  - saldo de la tarjeta de regalo
  - pagar con tarjeta de regalo
  - gift card
  - certificado de regalo
  - cobro con saldo sin confirmar
  - comprobando el cobro con saldo
  - pide a alguien con permiso de tarjetas de regalo
  - el saldo de la tarjeta no alcanza
  - no salió la comanda al pagar con tarjeta de regalo
  - pide código de gerente al vender tarjeta de regalo
  - se necesita autorización tarjeta de regalo
  - esta venta la empezó otra persona
---

## Antes de empezar

Si en *Atajos* no sale *Tarjeta de regalo*, esta computadora no tiene las tarjetas de regalo disponibles para el negocio. Vender pide el permiso de vender tarjetas de regalo, consultar el de consultarlas y pagar con saldo el de cobrar con ellas (de fábrica los traen cajero, gerente, administrador y dueño).

Si el negocio tiene prendido el PIN de gerente, quien puede consultar tarjetas pero no venderlas también puede tocar *Vender tarjeta*: al tocar *Cobrar …* sale «Se necesita autorización · Vender tarjetas de regalo por $…» y un gerente pone su código. Ese código vale sólo para esa venta y ese total. Para imprimir o mostrar el QR de esas tarjetas el mismo día no pide otro; al día siguiente, sí. Con el PIN de gerente apagado, o en una versión del POS que todavía no lo pide, *Vender tarjeta* sale apagado con «No tienes permiso para vender tarjetas de regalo. Pídeselo a tu gerente.»

## Pasos

1. Para vender una, con el carrito vacío, en la pestaña *Atajos* de *Cobrar* toca *Tarjeta de regalo* y luego *Vender tarjeta*.
2. Elige un monto o escribe *Otro monto*. En «¿Cómo la entregas?» elige *Imprimir*, *Entregar al comprador*, *WhatsApp* o *Correo*; con WhatsApp o correo, llena el teléfono o el correo y *De parte de*.
3. Toca *Cobrar …* y cobra esa cuenta en la pantalla que se abre.
4. Para ver el saldo de una tarjeta, en *Tarjeta de regalo* toca *Consultar saldo*; escribe su código en *Teclear código* y toca *Verificar*, o toca *Escanear* y léelo con un lector USB.
5. Para pagar una venta con saldo, en la pantalla del cobro toca *Tarjeta de regalo* e identifica la tarjeta igual que al consultarla.
6. En *Monto a pagar con saldo*, deja el monto o bájalo, y toca *Pagar con saldo*.

## Problemas frecuentes

- Si el saldo no alcanza para toda la venta, se abre la *Cuenta abierta* con «Ya pagó $… con saldo…» y «Falta $… de $…»: toca *Cobrar $…* y cobra lo que falta con otra forma de pago. La comanda y el ticket con los productos salen cuando la venta queda pagada. Eso llega con una versión nueva de la app; antes, la venta quedaba en *Más* › *Cuentas*: ábrela ahí y toca *Cobrar $…*.
- Si aparece «Las tarjetas de regalo están apagadas. Pídele a un administrador o al dueño que las prenda.», todavía no se pueden vender en este negocio.
- Si aparece «La tarjeta se vende en su propia cuenta. Cobra o guarda esta venta primero.», cobra o guarda la venta del carrito y vuelve a *Vender tarjeta*.
- En Windows, *Escanear* no usa la cámara: abre un campo («La cámara no está disponible en Windows todavía…») donde el lector USB escribe el código, o lo escribes tú, y luego tocas *Verificar*.
- Si aparece «Comprobando el cobro con saldo…», no vuelvas a cobrar con la tarjeta. Si tocas *Lo reviso después*, el aparato lo revisa solo cuando vuelve la conexión: sale «Cobro con saldo recuperado» (sí se cobró) o «Hay una venta por recuperar» (no se cobró: toca *Recuperar venta*). «Cobro con saldo recuperado» le sale a quien esté en esa sucursal, aunque la app se haya cerrado o haya entrado otra persona, hasta que alguien toque *Entendido*.
- Si arriba del carrito sale «Cobro con saldo sin confirmar: se pidieron $…», un cobro con tarjeta de regalo de este aparato sigue sin respuesta y todavía puede cobrarse: no vuelvas a cobrar esa venta, ni con la tarjeta ni en efectivo. Se quita sola cuando el cobro se confirma o se rechaza. Esa franja llega con una versión nueva de la app; si no la ves, igual no cobres otra vez esa venta.
- Si esa franja además dice «Pide a alguien con permiso de tarjetas de regalo que entre para revisarlo.», quien tiene la sesión no puede revisar ese cobro: que entre por *Cambiar usuario* alguien con permiso de cobrar con tarjetas de regalo (de fábrica, cajero, gerente, administrador o dueño). El aparato lo revisa solo en cuanto esa persona entra.
- Si aparece *Teléfono* al consultar, también puedes buscarla por el teléfono del cliente: toca *Teléfono*, escribe sus 10 dígitos y toca *Pedir código*; luego escribe el *Código de 6 dígitos* que le llega por WhatsApp (sólo si ese teléfono tiene tarjetas de regalo) y toca *Verificar*.
- Si en el cobro la fila *Tarjeta de regalo* sale apagada con «Para pagar con tarjeta de regalo, la venta necesita productos del catálogo.» (en una versión anterior, «…necesita artículos del catálogo.»), la venta sólo trae montos tecleados: con saldo se pagan ventas con productos del catálogo.
- Si al salir sin cobrar lo que falta aparece «La cuenta sigue abierta con saldo por cobrar. También la encuentras en Más › Cuentas.», toca *Ver cuenta* para volver a cobrarla, o búscala después en *Más* › *Cuentas*. Su comanda sale hasta que la cobres completa.
- Si el aviso «Cobro con saldo recuperado» (o la ventana de la cuenta, después de «Ya pagó … con saldo de la tarjeta…») dice «La venta quedó pagada. Si falta su ticket o su comanda, reimprímelos en Más › Cuentas.», el cobro sí se hizo y la venta ya está pagada: entra a *Más* › *Cuentas*, abre esa venta y toca *Reimprimir comanda* o imprime su ticket si no salieron. Ese texto llega con una versión nueva de la app.
- Si sale «Esta venta la empezó …: que la retome con su sesión.», la venta quedó guardada a nombre de otra persona, con el código que le dio un gerente: que esa persona entre por *Cambiar usuario* y toque *Reintentar*. No se borra ni se cobra dos veces.
- Si sale «La autorización ya no sirve para esta venta de tarjetas de regalo. Pide el PIN otra vez.», toca *Cobrar …* otra vez y que un gerente ponga su código.
- Si el teclado dice «Ese PIN no autoriza «vender tarjetas de regalo»» (en versiones anteriores, «Ese código no autoriza…»), el PIN no es de alguien que pueda venderlas: que lo ponga otro gerente o el dueño.

## Sin internet

- Si aparece «Sin conexión: las tarjetas de regalo necesitan internet», no se puede vender, consultar ni pagar con saldo hasta que vuelva la conexión.
- Si al pedir el código sale «Necesitas conexión para pedir autorización», espera a que vuelva la conexión.
