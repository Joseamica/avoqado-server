---
title: Abrir y cerrar la caja en el POS Android
description: Abre la caja con el monto inicial y ciérrala con el conteo del efectivo en el POS Android; incluye el corte.
product: android
category: caja
task: abrir-y-cerrar-caja
requiredPermissions:
  - payments:create
  - cash-drawer:pos-section
  - payments:read
money: true
sourceRepo: avoqado-android
sourceRef: ce0fe7368e22dc457224618b912ecbf12ba61434
deviceTested: 2026-12-05
keywords:
  - abrir caja
  - cerrar caja
  - turno de caja
  - corte de caja
  - corte parcial
  - arqueo
  - fondo de caja
  - dejar fondo para mañana
  - cuánto retirar
  - retirar la venta del día
  - fondo para mañana
  - turno en curso
  - caja actual
  - cobré antes de abrir la caja
  - guardando el cierre
---

## Antes de empezar

*Caja* en *Más* sale a quien su puesto le da «Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño).

## Pasos

1. En *Más*, toca *Caja*. En el teléfono, toca luego *Caja actual*.
2. Para abrir, toca *Abrir caja*, escribe el *Monto inicial ($)* y toca *Abrir caja*. El monto no se llena solo: cuenta el fondo del cajón, sin el efectivo que hoy ya cobraste con la caja cerrada, porque ése se suma solo.
3. Para ver cómo va la caja sin cerrarla, toca *Corte parcial*.
4. Para cerrar, toca *Cerrar caja* y escribe en *Conteo real ($)* todo el efectivo del cajón, con el fondo inicial y la venta del día. Si dejas fondo, prende *Dejar fondo para mañana* (desde la versión 2.25.71).
5. Toca *Cerrar caja*. Si pregunta «¿Contaste lo que quedó dentro del cajón?», toca *Volver a contar* o *Cerrar con este conteo*.
6. Sale el *Corte de caja* con el resultado. Toca *Imprimir corte* para sacarlo en papel.

## Si dice «Guardando el cierre…»

Desde la versión 2.25.85, mientras dice *Guardando el cierre…* la hoja no se quita, aunque la arrastres, toques fuera o gires la tableta. Con internet malo tarda unos segundos (hasta medio minuto en una versión anterior a la 2.25.88): espera a que salga el *Corte de caja*. Si dice *Diferencia por confirmar*, tu cierre ya quedó guardado y se envía solo: no la cierres otra vez. Antes de la 2.25.85, no quites la hoja ni gires la tableta mientras guarda; si ya la quitaste y no salió el corte, mira *Caja actual*: si la caja sigue abierta, ciérrala otra vez; si ya no, el corte está en *Historial*.

## Si ya cobraste en efectivo antes de abrir

Desde la versión 2.25.84, la hoja lo avisa: «Hoy ya se cobraron $… en efectivo en esta caja antes de abrir…». El campo cambia a *Fondo (sin los $…)* y debajo dice con cuánto empieza la caja. Si el botón dice *Revisando…*, espera unos segundos. Mientras cuentas el cajón el importe se pone al día solo, y entre paréntesis dice hasta qué hora cuenta («de 9:11 a 16:40»): si alguien cobró en efectivo después de esa hora, resta también ese cobro. En una versión anterior, o sin internet desde el principio, no avisa: réstalo tú. Si lo cuentas también en el monto inicial, el corte sale con un *Faltante* por esa cantidad que no es real.

## El desglose por forma de pago

Con *Corte que cuadra con el banco* prendido en el panel, el corte sale en *Efectivo*, *Lo deposita Avoqado* (antes de comisiones) y *Otras formas de pago*, cada una con su nombre; está desde la versión 2.25.81. El *Efectivo esperado* se calcula igual, y un corte ya cerrado sale siempre como se cerró.

## Dejar fondo para mañana

Está desde la versión 2.25.71; en una versión anterior no aparece: actualiza la app. Con *Dejar fondo para mañana* prendido, escribe el *Fondo para mañana ($)*: debajo dice «Vas a retirar $… y dejar $… en el cajón.» Si lo contado no alcanza, dice cuánto falta y «No retires nada.» La hoja recuerda el último fondo que usaste en este aparato.

Al cerrar, el corte dice qué hacer: «Retira $… del cajón y guárdalo. Quedan $… de fondo para mañana.», o «Entrega $… al gerente.» si tu puesto no puede retirar. El papel y el *Historial* dicen *Fondo para mañana* y *Retiro calculado*.

## Sin internet

Si dice «Caja abierta sin conexión: se sincronizará al recuperar la red», la caja quedó abierta en el aparato y se envía sola cuando vuelve la conexión.

Si cierras sin conexión, el corte dice «Sin conexión: este corte sólo cuenta lo cobrado en este aparato…»: el cierre se envía solo cuando vuelve la conexión.

El cálculo del fondo funciona igual sin conexión. Si al volver la conexión el corte dice «No retires nada: esta caja ya la había cerrado otro aparato.» o «No retires nada: el servidor no aceptó este cierre.», no saques dinero del cajón y avísale al gerente.
