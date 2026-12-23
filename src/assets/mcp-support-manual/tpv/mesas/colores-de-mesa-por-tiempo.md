---
title: Colores y tiempo de las mesas (naranja y rojo) en la terminal
description: Qué significa el color de cada mesa en la terminal, cuánto lleva abierta y cómo cambiar los minutos del naranja y el rojo.
product: tpv
category: mesas
task: colores-de-mesa-por-tiempo
requiredPermissions: []
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.24.2
sourceRepo: avoqado-tpv
sourceRef: 7153b5ae0e23f76d62420e8bb4948ab03a8cff33
keywords:
  - mesa roja en la terminal
  - mesa naranja en la terminal
  - mesa blanca en la terminal
  - ya no salen verdes las mesas
  - por qué la mesa está roja
  - colores de las mesas
  - cambiaron los colores de las mesas
  - cuánto lleva la mesa
  - tiempo de la mesa
  - minutos de la mesa
  - cambiar el color de las mesas
  - quitar los colores de las mesas
---

## Antes de empezar

En *Mesas*, cada mesa con cuenta dice cuánto lleva abierta, por ejemplo «52 min» o «1 h 35». Antes la mesa libre salía verde y la ocupada roja; ahora el rojo quiere decir que lleva mucho tiempo, igual que en el POS.

## Pasos

1. Mira el color: sólo el contorno gris, está libre; blanca (negra en modo claro), ocupada; naranja, pasó el primer tiempo (45 minutos); roja, el segundo (90 minutos).
2. Para cambiar los minutos, entra al panel en *Configuración › Mesas y plano* y busca *Colores por tiempo*. Hace falta el permiso para configurar el plano.
3. Escribe *Naranja después de* y *Rojo después de* (más que el naranja) y toca *Guardar*. Para quitar el naranja y el rojo, apaga *Activar colores por tiempo*.
4. En la terminal, entra otra vez a *Mesas* o desliza la lista hacia abajo: toma los minutos nuevos. También los toma sola cuando se mueve una cuenta.

## Problemas frecuentes

- «Una mesa que acaban de abrir ya no sale roja»: es lo normal. El rojo ahora avisa que la mesa lleva mucho tiempo, no que está ocupada.
- «La mesa está roja o naranja y ya pagaron una parte»: cuenta desde que se abrió la cuenta, no desde el último pago. Vuelve a salir libre al cobrar lo que falta.
- Con varias cuentas en una mesa, el tiempo y el color los da la más vieja.
- «Cambié los minutos en el panel y la terminal sigue igual»: entra otra vez a *Mesas* o desliza hacia abajo para actualizar.
- Si se ve el tiempo pero nunca naranja ni rojo, los colores están apagados en el panel.
- Una mesa que dice días, por ejemplo «4 d 20 h», tiene una cuenta que nadie cobró ni canceló: ábrela y revísala.

## Sin internet

El tiempo sigue avanzando y los colores siguen cambiando con los últimos minutos que bajó la terminal. Lo que otra caja abra o cobre mientras tanto se ve al volver el internet.
