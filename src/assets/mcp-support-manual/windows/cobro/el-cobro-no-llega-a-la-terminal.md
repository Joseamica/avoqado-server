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

Mientras la caja diga *Esperando respuesta de la terminal*, ese cobro sigue vivo: no lo mandes otra vez ni cobres en efectivo. Vuelve a cobrar sólo cuando la caja diga que no se cobró o que no se envió.

## Pasos

1. Mira la terminal. Si está pidiendo la tarjeta o ya dice que se aprobó, sí llegó: déjala terminar.
2. Si no muestra nada, revisa que tenga la app Avoqado abierta, con alguien adentro con su PIN y sin el aviso «Sin internet» o «Sin conexión con Avoqado».
3. En la caja, espera: suele resolverse solo cerca de un minuto. Si no quieres esperar, toca *Cancelar* y espera a leer «El cobro se canceló. No se cobró la tarjeta.».
4. Cuando diga que no se cobró o no se envió, mira otra vez la terminal. Si ahí dice aprobado, no cobres: busca la venta en *Ventas* (si tu puesto tiene «Ventas»).
5. Si la terminal tampoco cobró, toca *Reintentar* y en *Seleccionar terminal* fíjate en el nombre y el número de serie.

## Qué quiere decir cada aviso

- «No hay terminales conectadas»: ninguna está lista. Haz el paso 2 y toca *Reintentar*. No se cobró nada.
- «La terminal no está conectada. Este cobro NO se envió; no se cobró nada.»: haz el paso 2 y mándalo otra vez, o elige otra terminal.
- «Terminal ocupada: otro cobro de … Este cobro NO se envió a la terminal, no se cobró nada. …»: espera a que termine el otro o elige otra terminal.
- «No se confirmó el cobro en 30 s. Puedes volver a cobrar. …»: haz el paso 4 antes de cobrar otra vez. Si el banco lo aprueba tarde, se registra solo.
- «Estamos confirmando el cobro. No vuelvas a pasar la tarjeta.»: espera; todavía no se sabe.
- «Esta venta tiene un cobro pendiente de confirmar.»: otra terminal tampoco sirve. Toca *Revisar ese cobro*.

## Sin internet

El cobro con tarjeta necesita internet en la caja y en la terminal. Si la venta no tiene un cobro esperando respuesta, puedes cobrarla en efectivo.
