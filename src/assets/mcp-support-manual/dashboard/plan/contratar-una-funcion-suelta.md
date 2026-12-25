---
title: Comprar o cancelar una función suelta en el panel
description: En Configuración › Plan y facturación › Plan, «Funciones y promociones» vende funciones sin cambiar de plan; en «Tus contratos» las pagas o cancelas.
product: dashboard
category: plan
task: contratar-una-funcion-suelta
requiredPermissions:
  - billing:read
  - billing:subscriptions:read
  - billing:subscriptions:manage
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 4c6ec234b8259c762678e46facce9adc00cd0a9f
browserTested: 2026-12-24
keywords:
  - función suelta
  - cancelar una función
  - cancelé mi plan y me siguen cobrando una función
  - comprar una función sin cambiar de plan
  - se apagó una función
  - dónde pago la renovación
  - mi factura dice anulado
  - ajuste especial
  - add-on
  - quiero sólo comisiones
  - cuánto cuesta una función suelta
  - no me sale abrir pago seguro
  - cancelar renovación
  - ver ofertas y funciones
  - cancelé una y se fueron las dos
  - me rechazaron la tarjeta y no puedo cancelar
  - me llegó un correo de que no pudieron cobrar
  - ya no me sale reintentar pago
---

## Antes de empezar

*Plan y facturación* sale en *Configuración* para el dueño, el administrador o un puesto con permiso de ver la facturación. Comprar, pagar y cancelar piden además permiso para gestionar suscripciones. Cada función es para la sucursal que tienes abierta y se cobra aparte de tu plan.

## Pasos

1. En *Configuración* › *Plan y facturación* › *Plan*, baja hasta *Funciones y promociones* y toca *Ver ofertas y funciones*. Cada función dice cuánto cuesta al mes, más IVA.
2. Marca las que quieres, hasta 8. Abajo sale el total con IVA: toca *Revisar cotización*.
3. Revisa *Total a pagar hoy*, marca *Acepto el cargo de hoy y las condiciones de renovación mostradas.* y toca *Aceptar condiciones y continuar al pago*.
4. Toca *Abrir pago seguro* y paga en la página segura de Stripe. De regreso, cuando diga «Tu compra está activa», toca *Continuar*.
5. Para dejar de pagar una, en *Tus contratos* toca *Cancelar renovación* › *Sí, cancelar la renovación*. La usas hasta el día que ya pagaste; si la renovación no se ha cobrado, se quita ese mismo día.

## Problemas frecuentes

- Si el banco rechaza la renovación, conservas la función 3 días más y llega el correo «No pudimos cobrar tu tarjeta». En *Tus contratos* dice hasta qué día: toca *Pagar* (en la primera hora puede no salir) y paga en la página que se abre. Esa tarjeta se queda para los meses siguientes. Si dice «Mientras tanto, está apagada.», al pagar se vuelve a prender.
- Si después dice «Contrato terminado», ya no se puede pagar ni se debe: en *Facturas* ese cobro sale «Anulado», sin *Reintentar Pago*. Si la quieres, cómprala otra vez.
- Al cancelar una sin cobrar, las que se cobran juntas se cancelan juntas: la ventana dice cuáles. Si el banco sí había cobrado, un aviso dice hasta qué día la conservas, sin más cobros.
- Si al cancelar sale «Tu suscripción tiene un ajuste especial…», no se canceló y se seguirá cobrando: pide que la cancele una persona del equipo de Avoqado. Si te pide esperar, revísalo en unos minutos y, si no quedó cancelada, hazlo otra vez.
- Dejar tu plan o quitar la tarjeta no cancela tus funciones: cancela cada una en *Tus contratos*. Si contratas un plan que ya la trae, deja de cobrarse aparte.
- Para dejar tu plan y pagar sólo funciones, en la tabla *Planes*, bajo Gratis, toca *Pasar a Gratis y conservar funciones*.
- Si arriba del total dice que un plan ya incluye las que marcaste, puede salirte mejor: *Ver* te lleva a él, sin cobrarte.
- Si cerraste antes de pagar, toca *Ver ofertas y funciones* › *Volver a comprobar*: ahí sale *Abrir pago seguro*. Si ya no la quieres, toca *Cancelar este intento*.
- Si no sale en la lista, ya la tienes o no se vende aparte: en la tabla *Planes* mira qué plan la trae.
- Si dice «… necesita …, y hoy la tienes sólo por un tiempo.», quita la que la necesita o elige un plan que traiga las dos. Si dice «… agrégalo con precio de lista o consérvalo.», marca también la que pide.
- Si dice «La cotización venció…», no se cobró nada: toca *Volver a elegir*.
- Si dice «Pago recibido», no pagues otra vez: se están activando. Si en unos minutos no cambia, pide que lo revise una persona del equipo de Avoqado.
- Si no la ves funcionar, préndela o ajústala en *Configuración*.
