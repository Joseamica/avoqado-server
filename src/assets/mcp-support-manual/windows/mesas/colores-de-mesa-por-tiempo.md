---
title: Colores de mesa por tiempo (naranja y rojo) en el POS Windows
description: Por qué una mesa se pone naranja o roja según el tiempo de su cuenta, y cómo cambiar los minutos o quitar los colores.
product: windows
category: mesas
task: colores-de-mesa-por-tiempo
requiredPermissions:
  - tables:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.25.69
sourceRepo: avoqado-android
sourceRef: 206171996720ea1896831bedd99d24df6ab8f1f5
keywords:
  - mesa roja
  - mesa naranja
  - por qué la mesa está roja
  - por qué la mesa está naranja
  - colores de las mesas
  - cambiar el color de las mesas
  - quitar los colores de las mesas
  - la mesa cambió de color
  - la mesa volvió a negra
  - colores por tiempo
  - tiempo de espera de la mesa
  - mesa abierta mucho tiempo
---

## Antes de empezar

Los colores salen en *Mesas* cuando el negocio tiene el servicio de mesas. Vienen prendidos con naranja a los 45 minutos y rojo a los 90; el dueño puede cambiar los minutos o apagarlos desde el panel.

## Pasos

1. En *Mesas* (plano, lista, *Sin acomodar* y *Sin mesa*), una mesa con cuenta abierta se pone naranja al pasar el primer tiempo y roja al pasar el segundo, contados desde que se abrió su cuenta más vieja.
2. Para cambiar el tiempo, entra al panel en *Configuración › Mesas y plano* y busca la tarjeta *Colores por tiempo*; hace falta el permiso para configurar el plano de mesas.
3. Escribe los minutos de *Naranja después de* (de 1 a 720) y de *Rojo después de* (más que el naranja y hasta 1440) y toca *Guardar*. Debe decir «Guardado».
4. Para quitar los colores, apaga el interruptor *Activar colores por tiempo* y toca *Guardar*: las mesas vuelven a su color normal.
5. El cambio llega a las cajas en unos 20 segundos (hasta 25 con internet lento); no hay que cerrar la app.

## Problemas frecuentes

- «¿Por qué la mesa está roja o naranja?»: la cuenta más vieja de esa mesa ya lleva más minutos que el límite. Cobrarla o cerrarla la regresa a su color normal.
- «La mesa volvió a negra» o «cambió de color sola»: alguien apagó los colores o cambió los minutos en el panel, o la cuenta se cerró.
- Con varias cuentas en una mesa, el color y el reloj los da la cuenta más vieja.
- Una mesa reservada o libre no cambia de color.
- Al guardar, si dice «Alguien más cambió los colores. Recarga la página.», otra persona guardó antes: recarga y vuelve a escribir los minutos.
- Si dice «El rojo debe ser mayor que el naranja», sube el rojo o baja el naranja.
- Si el panel dice «No se pudo confirmar si se guardó», recarga la página para ver cómo quedó antes de volver a guardar.
- Si no ves la tarjeta o los campos están apagados, tu usuario no tiene permiso para configurar el plano: pídeselo a quien administra el negocio.
- Un lector de pantalla dice el límite que ya pasó, por ejemplo «más de 45 minutos».
- En iOS todavía no se pintan los colores.

## Sin internet

- Sin internet los colores siguen con el último ajuste que bajó la caja, y el reloj corre en el aparato.
- Una mesa abierta sin internet cuenta desde la hora en que se abrió en esa caja. Al volver el internet toma la hora que registró el servidor y puede volver a contar desde cero (regresa a su color normal): es a propósito.
- Un cambio hecho en el panel con la caja sin internet llega cuando regrese la conexión.
