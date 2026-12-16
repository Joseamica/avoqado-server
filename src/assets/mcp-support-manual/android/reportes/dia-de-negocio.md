---
title: Entender a qué hora empieza y termina cada día de Informes y Cierre del día en el POS Android
description: Informes y Cierre del día cuentan cada día de 4:00 a. m. a 4:00 a. m. del día siguiente, en la hora de tu negocio, como el panel.
product: android
category: reportes
task: dia-de-negocio
requiredPermissions:
  - payments:read
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
deviceTested: 2026-12-04
keywords:
  - ventas de la madrugada en el día anterior
  - a qué hora empieza el día
  - a qué hora termina el cierre del día
  - la venta de la 1 de la mañana sale en el día anterior
  - ventas después de medianoche
  - informes no cuadra con el cierre del día
  - día de negocio
  - corte del día
  - 4:00 a. m.
---

## Antes de empezar

*Informes* es para quien puede ver reportes, y *Cierre del día* para quien tiene «Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño). La hora es la misma para todos los negocios y no se cambia: cada día empieza a las 4:00 a. m. en la zona horaria de tu negocio.

## Pasos

1. En *Más* › *Informes*, bajo los periodos sale «Días de 4:00 a. m. a 4:00 a. m. del día siguiente»: así se cuenta cada día, igual que en el panel.
2. Una venta de la 1:30 a. m. del sábado cuenta en el viernes. *1D* empieza a las 4:00 a. m.: entre las 12:00 a. m. y las 4:00 a. m. todavía trae la noche anterior.
3. *1S*, *1M*, *3M*, *1A* y *Personalizado* también van de las 4:00 a. m. del primer día a las 4:00 a. m. del día siguiente al último.
4. Si tu puesto tiene «Caja», en *Más* › *Cierre del día*, bajo el título sale el día que cierras, por ejemplo «Viernes 4 de diciembre · de 4:00 a. m. a 4:00 a. m.».
5. El *Cierre del día* (si tu puesto tiene «Caja») suma los cobros por la hora en que se hicieron; un cobro hecho sin internet cuenta con la hora del aparato.

## Problemas frecuentes

- Si tu puesto tiene «Caja» y *Informes* no cuadra con el *Cierre del día*: *Informes* cuenta las ventas como el *Resumen de Ventas* del panel y el *Cierre del día* suma cobros. Una cuenta abierta a las 3:50 a. m. y cobrada a las 4:10 a. m. sale en días distintos.
- Si no sale la leyenda «Días de 4:00 a. m. a 4:00 a. m. del día siguiente», la app es anterior y cuenta de 12:00 a. m. a 12:00 a. m.: actualízala.
- Si cambiaron la zona horaria del negocio en el panel, cierra sesión y vuelve a entrar para que el aparato tome la nueva.

## Sin internet

*Informes* dice «Sin conexión» y «Los informes se calculan en el servidor. Se vuelven a pedir solos al volver la conexión.», y el *Cierre del día* (si tu puesto tiene «Caja») dice «No se pudo cargar el cierre del día»: los dos necesitan conexión. Las ventas en efectivo que hagas sin internet se guardan en el aparato y suman a su día cuando vuelve la conexión.
