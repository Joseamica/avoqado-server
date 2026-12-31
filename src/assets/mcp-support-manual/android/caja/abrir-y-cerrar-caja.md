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
sourceRef: 37cc517115841518413c43fc5660ebc81050b2bb
deviceTested: 2026-12-05
keywords:
  - abrir caja
  - cerrar caja
  - turno de caja
  - corte de caja
  - corte parcial
  - no me deja cerrar la caja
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
  - el servidor no aceptó este cierre
  - ya lo vi y la caja sigue abierta
  - esta caja nunca quedó registrada
  - mi corte no aparece en el panel
  - no veo mi venta en efectivo en caja
  - sólo sale el reembolso en caja
  - se revela al cerrar la caja
  - cargando la caja
  - dice que no hay caja abierta
  - por sincronizar en caja
  - retiro falta sincronizarlo
  - caja abierta sin conexión
  - comprobante de apertura de caja
  - ticket del monto inicial
  - firmar el fondo de caja
  - no salió el comprobante del monto inicial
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

## Comprobante del monto inicial para firmar

Desde la versión 2.25.88, al tocar *Abrir caja* puedes prender *Imprimir comprobante para firmar*. Al abrir sale un papel con el negocio, la fecha y la hora, quién abrió, el monto inicial y la línea para la firma. Si contaste con billetes y monedas, también salen cuántos de cada uno; si después cambiaste el monto a mano, no. Viene apagado, y el aparato recuerda cómo lo dejaste.

- **No salió:** la caja sí quedó abierta. Arriba dice «No salió el comprobante del monto inicial. Revisa la impresora.»: revisa el papel y que esté encendida, y toca *Volver a imprimir*. No abras la caja otra vez.
- **«No hay impresora de tickets para el comprobante del monto inicial.»:** elige una en *Más*, *Impresoras y cajón*, y toca *Volver a imprimir*.
- **Sacarlo otra vez:** en *Caja*, toca el icono de impresora junto a quién abrió. Dice «REIMPRESIÓN».
- **Al cerrar** no sale este papel: usa *Imprimir corte*.

Sale igual sin internet.

## Si dice «Cargando la caja…»

Está revisando si otro aparato ya abrió la caja; con internet lento tarda unos segundos. Espera: si ya está abierta, sale sola. Si en unos 5 segundos no hay respuesta, o no hay internet, sale «No hay caja abierta» y puedes tocar *Abrir caja*. Si otro aparato ya la había abierto, al volver la conexión te quedas en esa misma caja, con su monto inicial: no se abren dos.

Antes de la versión 2.25.88, con internet lento podía decir «No hay caja abierta» aunque otro aparato ya la hubiera abierto: espera unos segundos antes de abrirla.

## Si tu cobro en efectivo no sale en «Movimientos», o sale sin importe

Pasa si tu puesto no puede ver el efectivo esperado: se cuenta a ciegas. No quiere decir que el cobro se perdió. Si tu cobro no sale ahí, no lo cobres otra vez: si tu puesto tiene «Ventas», búscalo en *Ventas*; si no, pídele a tu gerente que lo revise.

Desde la versión 2.25.88, cada *Venta en efectivo* sale con su hora y el nombre de quien cobró (o del vendedor elegido), y en lugar del importe dice «Se revela al cerrar la caja». Antes no salía ninguna venta: si se reembolsó una y se volvió a cobrar, sólo se veía el reembolso.

Desde la versión 2.25.88, la venta cobrada sin internet conserva la hora en que se cobró (y el día, si subió otro: «27 dic, 23:54»); antes, al volver la red, cambiaba a la hora en que subió.

## Si dice «Guardando el cierre…»

Desde la versión 2.25.85, mientras dice *Guardando el cierre…* la hoja no se quita, aunque la arrastres, toques fuera o gires la tableta. Con internet malo tarda unos segundos (hasta medio minuto en una versión anterior a la 2.25.88): espera a que salga el *Corte de caja*. Si el corte dice «Sin conexión: este corte sólo cuenta lo cobrado en este aparato…», tu cierre ya quedó guardado y se envía solo: no la cierres otra vez. Antes de la 2.25.85, no quites la hoja ni gires la tableta mientras guarda; si ya la quitaste y no salió el corte, mira *Caja actual*: si la caja sigue abierta, ciérrala otra vez; si ya no, el corte está en *Historial*.

## Si el corte dice «El servidor no aceptó este cierre»

Ese cierre no quedó: la caja sigue abierta. Regresa a *Caja*, toca *Ya lo vi* y espera a que salga abierta (puede tardar medio minuto); entonces ciérrala otra vez. Mientras, la pantalla puede ofrecerte *Abrir caja*: no hace falta, y si la tocas te regresa la misma caja, no abre otra. No retires dinero con ese corte. Suele pasar si a tu puesto le quitaron el permiso de cobrar con la caja abierta: si lo vuelve a decir, pídele al administrador que lo revise. El corte lo dice así desde la versión 2.25.88; antes decía «Sin conexión…» aunque hubiera internet, y el aviso sólo salía en *Caja*.

## Si el corte dice «Esta caja nunca quedó registrada»

Pasa si abriste la caja sin internet y otro aparato ya tenía abierta la caja del negocio. Tus ventas en efectivo no se pierden: suben solas y van a esa otra caja. No retires nada con ese corte; cuenta el dinero al cerrar la otra caja.

- Si los dos aparatos usan el mismo cajón, no tienes que mover nada.
- Si tu dinero está en otro cajón y lo juntas, anota en la otra caja, como *Entrada*, el fondo con el que abriste; si no, saldrá un sobrante.
- Las entradas y los retiros que anotaste cuando la otra caja ya estaba abierta también se van a ella solos. Los de antes se quedan en ese aparato y salen en rojo en *Caja*, en «Un movimiento no se registró»: anótalos en la otra y toca *Ya lo vi*.

En *Historial*, ese corte dice «Nunca quedó registrada», sin faltante ni sobrante. Sale así desde la versión 2.25.88; antes decía «Sin conexión…» y luego «Faltante» o «Sobrante», y no había que cobrarle nada a nadie por eso.

## Si ya cobraste en efectivo antes de abrir

Desde la versión 2.25.84, la hoja lo avisa: «Hoy ya se cobraron $… en efectivo en esta caja antes de abrir…». El campo cambia a *Fondo (sin los $…)* y debajo dice con cuánto empieza la caja. Si el botón dice *Revisando…*, espera unos segundos. Mientras cuentas el cajón el importe se pone al día solo, y entre paréntesis dice hasta qué hora cuenta («de 9:11 a 16:40»): si alguien cobró en efectivo después de esa hora, resta también ese cobro. En una versión anterior, o sin internet desde el principio, no avisa: réstalo tú. Si lo cuentas también en el monto inicial, el corte sale con un *Faltante* por esa cantidad que no es real.

## El desglose por forma de pago

Con *Corte que cuadra con el banco* prendido en el panel, el corte sale en *Efectivo*, *Lo deposita Avoqado* (antes de comisiones) y *Otras formas de pago*, cada una con su nombre; está desde la versión 2.25.81. El *Efectivo esperado* se calcula igual, y un corte ya cerrado sale siempre como se cerró.

## Dejar fondo para mañana

Está desde la versión 2.25.71; en una versión anterior no aparece: actualiza la app. Con *Dejar fondo para mañana* prendido, escribe el *Fondo para mañana ($)*: debajo dice «Vas a retirar $… y dejar $… en el cajón.» Si lo contado no alcanza, dice cuánto falta y «No retires nada.» La hoja recuerda el último fondo que usaste en este aparato.

Al cerrar, el corte dice qué hacer: «Retira $… del cajón y guárdalo. Quedan $… de fondo para mañana.», o «Entrega $… al gerente.» si tu puesto no puede retirar. El papel y el *Historial* dicen *Fondo para mañana* y *Retiro calculado*.

## Sin internet

Si al abrir la caja dice *Por sincronizar* junto a quién la abrió, la caja quedó abierta en el aparato y se envía sola: puedes cobrar y no hay que abrirla otra vez. Se quita cuando llega al servidor. Una versión anterior decía «Caja abierta sin conexión: se sincronizará al recuperar la red», a veces aunque sí hubiera internet.

Si arriba dice «Falta terminar de sincronizar la caja: los cobros que esperan se envían solos» (antes, «La apertura de caja aún no llega al servidor»), sigue cobrando y revisa el internet: no se pierde nada, y se quita sola.

Si al hacer un retiro dice «Retiro registrado. Falta sincronizarlo: se envía solo, no lo repitas.» (antes, «Se subirá al servidor cuando vuelva la conexión.», a veces aunque sí hubiera internet), el retiro ya quedó. No lo hagas otra vez: se restaría dos veces.

Si cierras sin conexión, el corte dice «Sin conexión: este corte sólo cuenta lo cobrado en este aparato…»: el cierre se envía solo cuando vuelve la conexión.

El cálculo del fondo funciona igual sin conexión. Si al volver la conexión el corte dice «No retires nada: esta caja ya la había cerrado otro aparato.» o «No retires nada: el servidor no aceptó este cierre.», no saques dinero del cajón y avísale al gerente.
