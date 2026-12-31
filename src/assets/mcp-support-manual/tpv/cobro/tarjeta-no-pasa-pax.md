---
title: Resolver una tarjeta que no pasa en la terminal PAX
description: Qué hacer en la terminal PAX si no lee la tarjeta, se acaba el tiempo, pide chip o sale rechazada, y cuándo no volver a pasarla.
product: tpv
category: cobro
task: tarjeta-no-pasa
deviceFamily: PAX
requiredPermissions:
  - payments:create
money: true
deviceTested: 2026-12-23
versionMin: 2.16.0
sourceRepo: avoqado-tpv
sourceRef: d0943783a043af0ca61327d84cdd90e7bb384b41
keywords:
  - no lee la tarjeta
  - no jala la tarjeta
  - se acabó el tiempo
  - tiempo de espera agotado
  - la tarjeta no pasa
  - no pasa la tarjeta
  - error en el pago
  - error al leer el chip
  - falla el contactless
  - pide chip
  - pago rechazado
  - tarjeta rechazada
  - puedo volver a pasar la tarjeta
---

## Antes de empezar

Mira qué dice la pantalla. Si es *Error en el Pago* y trae *Reintentar*, se puede volver a pasar la tarjeta. Si dice *Estamos confirmando el cobro* o «No vuelvas a pasar la tarjeta», no la pases: puede que sí se haya cobrado.

## Pasos

1. Si no se leyó la tarjeta («Tiempo de espera agotado», «No se detectó la tarjeta» o «Error al leer el chip»), toca *Reintentar*: no hace falta empezar otra venta.
2. Cuando diga *Acerca o inserta la tarjeta*, que el cliente la inserte o la deje sobre el lector, sin quitarla hasta que termine. Si el error fue del chip, límpialo antes.
3. Si sale «Pago rechazado» con el motivo, esa tarjeta no pasó: toca *Reintentar* para probar con otra tarjeta, o *Cancelar* para cobrar de otra forma.
4. Si empezaste el cobro en la terminal, *Cancelar* te regresa a *Forma de pago* (antes, *Método de pago*), con el mismo importe: elige *Tarjeta* o *Efectivo*.
5. Si el cobro lo mandó el punto de venta, *Cancelar* regresa la terminal al inicio y le avisa al punto de venta que no se cobró: desde ahí mándalo otra vez o cobra de otra forma.

## Problemas frecuentes

- Si dice que la tarjeta pide o requiere chip, o «El lector no aceptó esta tarjeta por contactless», toca *Reintentar* y que la inserte en la ranura del chip: acercarla otra vez no sirve.
- Sí se puede volver a pasar la tarjeta si *Reintentar* sale debajo de *Error en el Pago*. Si ese cobro estuviera en duda, la terminal no la vuelve a leer y sale *Estamos confirmando el cobro*. El *Reintentar* de la franja de arriba, «Sin internet», es otro: sólo busca la conexión.
- No la vuelvas a pasar, ni cobres en efectivo, si sale *Estamos confirmando el cobro*: sigue la guía para resolver un cobro sin confirmar en la terminal PAX.
- Tampoco la pases si no sabes cómo terminó el cobro (por ejemplo, se apagó la terminal o se cerró la app): primero busca ese cobro en el aviso de arriba o en *Pagos*.
- Si el cobro lo mandó el punto de venta y nadie toca nada, a los 2 minutos sale «El cobro se cerró sin cobrar. Vuelve a cobrar desde el punto de venta.»: mándalo otra vez desde ahí.
- «La tarjeta se retiró demasiado rápido.» o «Tarjeta retirada antes de tiempo.»: toca *Reintentar* y que no la quite hasta que termine.
- «Se detectaron múltiples tarjetas.»: toca *Reintentar* y que acerque una sola.
- «El cliente debe confirmar el pago en su teléfono o reloj»: toca *Reintentar*, que lo confirme ahí y lo vuelva a acercar.
- «Esta tarjeta no es compatible con contactless en esta terminal»: toca *Reintentar* y que la inserte en la ranura del chip.
- «Tarjeta rechazada por el chip.»: pide otra tarjeta.

## Sin internet

Sin conexión la terminal no lee la tarjeta: al tocar *Reintentar* sale «Sin conexión a internet». Si empezaste el cobro en la terminal, toca *Cobrar en Efectivo*. Si lo mandó el punto de venta, toca *Reintentar* cuando vuelva la red, o *Cancelar*. Si la conexión se cae mientras el banco contesta, sale *Estamos confirmando el cobro*: no vuelvas a pasar la tarjeta.
