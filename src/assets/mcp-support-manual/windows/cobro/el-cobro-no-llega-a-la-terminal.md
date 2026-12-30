---
title: El cobro no le llega a la terminal en el POS Windows
description: Qué revisar cuando mandas un cobro y la terminal no hace nada, y cuándo puedes mandarlo otra vez sin cobrar doble, en el POS Windows.
product: windows
category: cobro
task: el-cobro-no-llega-a-la-terminal
requiredPermissions:
  - payments:create
money: true
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - mando el cobro y no le llega a la terminal
  - la terminal no recibe el cobro
  - no llega el cobro a la terminal
  - no hay terminales conectadas
  - esperando respuesta de la terminal
  - la terminal no hace nada
  - no aparece mi terminal
  - la tablet no encuentra la terminal
  - la terminal no esta conectada
  - puedo volver a mandar el cobro
  - se queda esperando la terminal
  - no se conecta con la terminal
  - buscando terminales
---

## Antes de empezar

Mientras la caja diga *Esperando respuesta de la terminal* o «Estamos confirmando el cobro…», ese cobro sigue vivo: no lo mandes otra vez ni cobres en efectivo. Cuando termine, lee qué dice: si no se envió, no se cobró nada; sólo si dice «Puedes volver a cobrar», haz los pasos 5 y 6.

## Pasos

1. Mira la terminal. Si está pidiendo la tarjeta o ya dice que se aprobó, sí llegó: déjala terminar.
2. Si no muestra nada, revisa que tenga la app Avoqado abierta, con alguien adentro con su PIN y sin el aviso «Sin internet» o «Sin conexión con Avoqado».
3. En la caja, espera: suele resolverse solo cerca de un minuto. Si no quieres esperar, toca *Cancelar* y espera a leer «El cobro se canceló. No se cobró la tarjeta.».
4. Si dice que se canceló o que no se envió, y la cuenta se sigue debiendo, toca *Reintentar tarjeta* o *Reintentar* y elige bien la terminal. Si sólo sale *Volver al carrito*, lee el aviso antes de cobrar otra vez.
5. Sólo si dice «No se confirmó el cobro en 30 s. Puedes volver a cobrar…», antes de cobrar mira *Pagos* en la terminal y *Ventas* en la caja (si tu puesto tiene «Ventas») y pregúntale al cliente si le llegó el cargo.
6. Si sale aprobado o le llegó el cargo, no cobres otra vez, tampoco en efectivo, y avísale a un gerente. Si no hay nada en ningún lado, ya puedes volver a cobrar.

## Qué quiere decir cada aviso

- «No hay terminales conectadas»: ninguna está lista. Haz el paso 2 y toca *Reintentar*. No se cobró nada.
- «La terminal no está conectada. Este cobro NO se envió; no se cobró nada.»: haz el paso 2 y mándalo otra vez, o elige otra terminal.
- «Terminal ocupada: otro cobro de … Este cobro NO se envió a la terminal, no se cobró nada. …»: espera a que termine el otro o elige otra terminal.
- «No se confirmó el cobro en 30 s. Puedes volver a cobrar. …»: haz los pasos 5 y 6 antes de cobrar otra vez. Si el banco lo aprueba después, se registra solo y le avisa al dueño y a los gerentes para devolverlo.
- «La cuenta ya está pagada. Este cobro NO se envió.»: no lo reintentes, esa cuenta ya no se debe.
- «Estamos confirmando el cobro. No vuelvas a pasar la tarjeta.»: espera; todavía no se sabe. No la cobres de ninguna forma, tampoco en efectivo.
- «Esta venta tiene un cobro pendiente de confirmar.»: otra terminal tampoco sirve. Toca *Revisar ese cobro*.

## Sin internet

El cobro con tarjeta necesita internet en la caja y en la terminal. Si esta venta nunca se mandó a la terminal, puedes cobrarla en efectivo. Si ya la mandaste y sigue sin confirmarse, no vuelvas a cobrarla, tampoco en efectivo: espera a que vuelva el internet. Sólo si dice «Puedes volver a cobrar», haz los pasos 5 y 6; si no los puedes revisar, espera.
