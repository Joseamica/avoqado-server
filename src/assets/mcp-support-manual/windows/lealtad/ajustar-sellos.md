---
title: Ajustar los sellos de un cliente en el POS Windows
description: Corrige cuántos sellos tiene la tarjeta de un cliente, con su motivo, desde Clientes en el POS Windows.
product: windows
category: lealtad
task: ajustar-sellos
requiredPermissions:
  - customers:read
  - loyalty:read
  - loyalty:adjust
featureCode: LOYALTY_PROGRAM
gateKind: FEATURE
versionMin: 2.25.32
sourceRepo: avoqado-android
sourceRef: 217e15168f44865ee10b37b68ef282215d5f859d
keywords:
  - ajustar sellos
  - no se pudo confirmar si se guardaron los sellos
  - corregir sellos
  - tarjeta de sellos
  - agregar sellos a mano
  - lealtad
  - candado en ajustar sellos
  - pide código para ajustar sellos
---

## Antes de empezar

La *Tarjeta de sellos* sale en la ficha del cliente cuando el negocio tiene su programa de sellos y su plan incluye la lealtad. *Ajustar sellos* aparece con el permiso de ajustar la lealtad. Si no lo tienes y el negocio tiene prendido el *PIN de gerente*, el botón sale con un candado y, al tocarlo, pide el PIN de un gerente que sí tenga ese permiso (en versiones anteriores, sin el permiso el botón no aparecía). Si *Clientes* no sale en *Más*, lo escondieron en *Personalizar menú* de esta computadora.

## Pasos

1. En *Más*, toca *Clientes* y toca al cliente.
2. En *Tarjeta de sellos*, toca *Ajustar sellos*.
3. En «¿Cuántos sellos tiene?», escribe el total que debe quedar, de 0 al máximo de la tarjeta.
4. Escribe el *Motivo* (al menos 5 letras) y toca *Guardar*: sale «¡Sellos ajustados!». Mientras guarda, el botón gira y la ventana no se cierra.

## Problemas frecuentes

- Si el total llega al máximo, la tarjeta se completa: el cliente gana su premio y empieza una tarjeta nueva en 0.
- Si sale «Los sellos de este cliente cambiaron mientras tanto…», revisa el total nuevo y vuelve a ajustar.
- Si sale «Ese PIN no autoriza «ajustar los puntos o sellos de un cliente»» (en versiones anteriores, «Ese código no autoriza…»), el PIN es de alguien que tampoco tiene ese permiso: pide el de otro gerente.
- Si al tocar *Guardar* vuelve a pedir el PIN, pasaron más de 45 segundos desde que se autorizó, o ya se usó en un intento que no se pudo confirmar: que el gerente lo teclee otra vez; lo que escribiste no se pierde. Si cancelan el teclado, queda en gris «Se necesita autorización» y *Guardar* lo vuelve a pedir.

## Sin internet

- Si aparece «Sin conexión: los sellos se ajustan con internet» en la ficha, la tarjeta no se pudo leer: vuelve a abrir al cliente cuando regrese la red.
- Si aparece dentro de *Ajustar sellos*, el ajuste no salió: toca *Guardar* cuando regrese la red.
- Si sale «No se pudo confirmar si se guardó», el internet falló justo al guardar. Toca *Guardar* otra vez con el mismo total y el mismo motivo: no se suma dos veces. Si ya cerraste la ventana, vuelve a abrir al cliente y mira cuántos sellos tiene antes de ajustar otra vez; si iba a completar la tarjeta, ahora se ve en 0 porque ya ganó su premio.
- En versiones anteriores, «Sin conexión: los sellos se ajustan con internet» dentro de *Ajustar sellos* podía salir aunque el ajuste sí hubiera quedado: no lo repitas sin revisar antes los sellos en la ficha del cliente.
- Si en el teclado del PIN sale «Necesitas conexión para pedir autorización», no hay red: la autorización necesita internet.
