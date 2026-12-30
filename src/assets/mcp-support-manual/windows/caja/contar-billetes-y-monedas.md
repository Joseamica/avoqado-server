---
title: Contar billetes y monedas al abrir o cerrar la caja en el POS Windows
description: Escribe cuántos billetes y monedas hay de cada uno y el POS Windows suma el total de la caja.
product: windows
category: caja
task: contar-billetes-y-monedas
requiredPermissions:
  - payments:create
  - cash-drawer:pos-section
  - payments:read
money: true
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: cc5f92cd79f32172c4f96de03f8d5c2b6bffa2f2
deviceTested: 2026-12-28
keywords:
  - contar billetes y monedas
  - contar billetes
  - contar monedas
  - contar por denominación
  - desglose de billetes
  - arqueo por denominación
  - arqueo de inicio de turno
  - arqueo de fin de turno
  - cuántos billetes de 500
  - calculadora de efectivo
  - sumar el efectivo de la caja
  - otro importe
  - usar este total
  - no se cierra la ventana al tocar fuera
  - se me borró lo que conté
  - corregir cuántos billetes conté
---

## Antes de empezar

Desde la versión 2.25.88, *Abrir caja* y *Cerrar caja* traen el botón *Contar billetes y monedas*. Es opcional: si ya sabes el total, escríbelo como siempre. El conteo sólo suma: al guardar, el corte y el *Historial* llevan el total, no cuántos billetes hubo de cada uno.

## Pasos

1. En *Más*, toca *Caja* y luego *Abrir caja* o *Cerrar caja*.
2. Toca *Contar billetes y monedas*.
3. Toca un billete o una moneda y escribe cuántos hay con el teclado de números de esa pantalla, o usa *+* y *−*. Con el teclado de la computadora, *Enter* o *Tab* pasa al que sigue.
4. Si tienes efectivo que ya viene contado, como un rollo de monedas, toca *Otro importe* y escribe sus pesos.
5. Revisa el *Total contado* y toca *Usar este total*: el total pasa solo al monto de la caja.
6. Termina con *Abrir caja* o *Cerrar caja*. Para corregir antes, toca *Editar*.

## Qué contar

- Al abrir, sólo el fondo con el que empieza la caja. Lo que hoy ya cobraste en efectivo con la caja cerrada se suma solo: si también lo cuentas, el corte saldrá con un *Faltante* que no es real.
- Al cerrar, todo lo que hay dentro del cajón, con el fondo.

## Problemas frecuentes

- *Toco fuera y la ventana no se cierra*. Con algo contado no se cierra sola, para que no pierdas el conteo. Para salir usa la *X* o la tecla *Esc*: ahí lo contado se borra.
- *Escribí otro total a mano*. Vale lo que dice el monto de la caja: el detalle de los billetes se quita para que no contradiga ese número.
- *Lo que escribo sale en otro billete*. Se escribe en el renglón que tiene el marco: es el último que tocaste. Toca el correcto y sigue.
- *Me equivoqué de cantidad*. Tócala, borra con la última tecla del teclado de números y escribe la correcta, o usa *+* y *−*. Lo que tecleas se agrega al final: si dice 4 y escribes 5, queda 45.
- *No me deja escribir la cantidad*. Son piezas, no pesos: sólo números enteros, hasta 9999, y el punto está apagado. Los pesos sueltos van en *Otro importe*.
- *No dice cuánto debería haber*. Así es: se cuenta sin ver lo esperado, y la diferencia sale en el corte.
- *No sale el botón*. Actualiza la app a la versión 2.25.88 o más nueva.
- *Quiero ver después cuántos billetes hubo de cada uno*. No se guarda ni se imprime. Si lo necesitas, anótalo en la *Nota (opcional)* al cerrar.

## Sin internet

Contar funciona igual sin conexión: la suma se hace en el aparato. La apertura o el cierre se envía solo cuando vuelve.
