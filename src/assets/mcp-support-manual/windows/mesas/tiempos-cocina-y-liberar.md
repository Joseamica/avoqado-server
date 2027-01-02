---
title: Liberar tiempos y la comanda que sale de la pantalla de cocina en el POS Windows
description: Liberar tiempos desde la caja o la cocina, cuándo sale la comanda de la pantalla de cocina, cómo terminarla de un toque y cómo regresarla.
product: windows
category: mesas
task: tiempos-cocina-y-liberar
requiredPermissions:
  - orders:read
  - orders:update
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.25.55
sourceRepo: avoqado-android
sourceRef: 36b5cb412cd95a5d6611dda5a02d3326041eb542
keywords:
  - segundo tiempo
  - no me deja marcar el segundo tiempo
  - liberar tiempo
  - en espera de liberar
  - tiempos de servicio
  - no me quita pedidos pasados
  - comandas viejas en la pantalla de cocina
  - la comanda no se quita de la pantalla
  - recientes
  - deshacer comanda
  - servicio y entregas
  - ver preparación y liberar
  - separé la cuenta y no aparece el producto para liberar
  - esa estación no tiene impresora al liberar
  - la caja y la cocina liberaron al mismo tiempo
  - terminar comanda
  - ya no me deja cerrar las comandas
  - hay que scrollear para ver las comandas actuales
  - la comanda cambió revisa el tablero
  - la caja todavía tiene que liberar
  - terminar comanda gris sin conexión
  - espera a que se sincronice
  - no se pudo confirmar revisa el tablero
  - liberé un tiempo y la pantalla de cocina estaba apagada
  - no me deja liberar un tiempo sin internet
  - se fue el internet y no puedo liberar el segundo tiempo
  - avance de cocina en operaciones por revisar
  - la hoja de liberar no dice la mesa
  - al cobrar me sale en espera de liberar
  - cobré la mesa y el postre no llegó a la cocina
  - liberar y cobrar está en gris
  - sólo me sale cobrar sin liberar
  - falta en barra al liberar un tiempo
  - reimprimir ticket repite la hoja que ya salió
  - le puse impresora a la estación y reimprimir no saca nada
  - marcar que ya salió la comanda
  - botón listo en cocina
---

## Antes de empezar

En una mesa con tiempos (Primer, Segundo, Tercer tiempo…), lo *Inmediato* llega a la cocina como «Pendiente» y los demás tiempos llegan como «En espera de liberar»: la cocina los ve, pero no los prepara hasta que alguien los libera. Los tiempos vienen en los planes que traen servicio de mesas; el plan Gratis no.

## Pasos

1. Desde la caja: en *Más › Servicio y entregas* (o en la cuenta, *⋯* del tiempo › *Ver preparación y liberar*) toca *Liberar*, elige cuántos y confirma. Con impresora sale el ticket «LIBERAR»; con sólo pantalla, no.
2. Para que la cocina libere: en el panel, *Configuración › Tiempos de servicio*, prende *La cocina puede liberar tiempos desde su pantalla* (viene apagado). La pantalla de cocina lo nota en un minuto.
3. En *Más › Pantalla de cocina*, cada producto avanza con *Preparar* y *Marcar listo* (eliges cuántos); con el interruptor prendido también sale *Liberar*, sin ticket. Sin tiempos, un solo botón *Listo*.
4. Con todo «Listo» o entregado, la comanda sale sola a *Recientes* una hora; si lo último se canceló, toca *Enterado*. *Terminar comanda*, abajo de sus productos, la quita de un toque: confirma con *Terminar*.
5. Para regresarla si se marcó o se terminó por error: en la pantalla de cocina toca *Recientes* y luego *Deshacer*. Lo que estaba «Listo» vuelve a «Preparando».
6. La entrega a la mesa se sigue marcando con *Entregar* en *Servicio y entregas*.

## Problemas frecuentes

- Al tocar *Pagar* en una mesa sale «En espera de liberar» (desde la 2.25.85): tiene productos que la cocina no prepara hasta que se liberen. *Liberar y cobrar* los manda a preparar y sigue con el cobro; *Cobrar sin liberar* cobra y los deja en espera. Cerrar la ventana no cobra nada. Si se cobra por partes, sale una vez, no en cada una.
- En esa ventana sólo sale *Cobrar sin liberar*, con «Desde aquí no lo puedes liberar. Avisa al mesero de la mesa.»: la mesa es de otro mesero, o en el panel a tu puesto le quitaron el permiso de crear cuentas.
- *Liberar y cobrar* sale en gris con «La ronda se está confirmando. Espera un momento.»: la ronda se acaba de enviar. Espera unos segundos con la ventana abierta y se prende solo.
- Se cobró la mesa y un tiempo se quedó sin preparar: se cobró sin liberarlo. Libéralo desde *Más › Servicio y entregas*, aunque la cuenta ya esté pagada. Con una versión anterior a la 2.25.85 la caja no avisa; desde ésa, puede no avisar si la red va muy lenta y se toca *Pagar* en cuanto se abre una mesa que mandó otra tablet.
- «No me deja marcar el segundo tiempo»: está «En espera de liberar». Libéralo desde *Servicio y entregas* o prende el interruptor de arriba para que la cocina lo libere.
- La cocina no ve *Liberar*: el interruptor está apagado, o la persona no tiene permiso para actualizar cuentas.
- El ticket «LIBERAR» no dice la mesa, sólo el folio: desde la 2.25.85 dice la mesa o el nombre de la cuenta; si lo liberas desde *Más › Servicio y entregas*, desde la 2.25.88. También dice «Para llevar», «Entrega» o «Recoger» si lo elegiste. Actualiza la app.
- Si la caja y la cocina liberan el mismo tiempo casi a la vez, se libera una sola vez y ninguna de las dos avisa error; si la otra tenía la ventana abierta, cambia sola a «0 disponibles».
- Separé la cuenta con algo en espera: cada producto se libera desde la cuenta donde quedó, y la cocina conserva su misma comanda, con el folio de siempre. Si la cuenta nueva ya se cobró y faltaba liberar algo, búscalo en la cuenta original o en *Servicio y entregas*.
- Al liberar un tiempo que va a varias estaciones sale «Falta en Barra. Esa estación no tiene impresora…» (desde la 2.25.87): lo de las demás ya salió. Ponle una impresora a esa estación en el panel y toca *Reimprimir ticket* › *Reimprimir*: sale sólo lo que falta. Si ya lo avisaste de palabra, toca *Ya avisé a cocina*. Con una versión anterior, *Reimprimir ticket* puede repetir lo que ya salió y no usa la impresora recién puesta: avisa de palabra y actualiza la app.
- Con internet, liberar a una estación que sólo tiene pantalla ya no avisa «Esa estación no tiene impresora…»: la cocina lo ve en su pantalla.
- En *Servicio y entregas* un producto que se anuló aparece en unos segundos como «CANCELADO · …» con «Cancelado en la caja: ya no se prepara ni se entrega.», sin cerrar la hoja.
- Si un producto va a dos estaciones (cocina y barra), la pantalla de cocina no ofrece *Liberar*: lo libera la caja desde *Servicio y entregas*, para las dos a la vez.
- Comandas de días pasados que no se quitaban: las de una cuenta ya cobrada o cancelada se archivan solas al terminar el día del negocio (a las 4:00 a. m., y al menos una hora después de su último cambio). Las de una cuenta todavía abierta se quedan.
- *Terminar comanda* (y todo lo de *Terminar comanda* y *Deshacer* de abajo) existe desde la versión 2.25.64 del POS; con una anterior no sale el botón. Deja «Listo» todo lo que faltaba, también lo que espera su tiempo, y dice «Comanda terminada». No pide PIN: lo usa quien puede marcar listo. Sin tocarlo, una comanda con algo retenido se queda en la pantalla.
- Después de *Terminar comanda*, *Deshacer* regresa como «Preparando» también lo que esperaba su tiempo.
- No veo *Terminar comanda*: sólo sale en las comandas con tiempos que todavía tienen algo sin terminar, a quien puede marcar listo y con la app actualizada.
- *Terminar comanda* se ve gris y dice «Espera a que se sincronice»: esa comanda tiene un cambio de esta pantalla que todavía no sube. Espera unos segundos con internet y vuelve a intentar.
- Al terminar dice «La comanda cambió. Revisa el tablero.»: otra pantalla o la caja la cambió mientras la veías (por ejemplo, alguien tocó *Deshacer*). No se cambió nada: mira el tablero y vuelve a intentar si hace falta.
- Al terminar dice «La caja todavía tiene que liberar: …»: ese producto se prepara en dos estaciones (cocina y barra) y su tiempo sigue retenido. Lo demás ya quedó listo; la caja lo libera desde *Servicio y entregas* y la comanda sigue en la pantalla mientras tanto.
- *Deshacer* dice «Actualiza la app de la pantalla de cocina…»: esa tablet tiene una versión anterior; actualízala.
- *Deshacer* dice «Esta comanda cambió desde que abriste Recientes»: ciérralo y vuelve a abrir *Recientes*.
- *Deshacer* dice «Pasó más de una hora…»: después de una hora ya no se regresa desde *Recientes*; la caja puede corregir el producto desde *Servicio y entregas*.

## Sin internet

- Desde la 2.25.85, la caja libera sin internet también lo que se mandó durante la caída y lo que se mandó antes, si en ese aparato ya se había abierto la cuenta: *⋯* del tiempo › *Ver preparación y liberar* › *Liberar*. Dice «Pendiente de sincronizar» y sube solo. Liberar no impide cobrar la mesa, y el aviso «En espera de liberar» al cobrar también sale sin internet, con lo que ese aparato tenga guardado. Con una versión anterior, lo mandado durante la caída se libera hasta que vuelve la red.
- Dice «La cuenta todavía no se puede leer del servidor, así que aquí no se ve lo que ya tiene»: ese aparato nunca había abierto esa cuenta con internet. Libéralo desde la caja que la mandó o avisa a cocina.
- En *Operaciones por revisar* sale «Avance de cocina» con «El pedido de este producto no entró a la cuenta: ya no se prepara…»: al volver la red, el pedido se rechazó, así que lo liberado tampoco cuenta. Avisa a cocina, vuelve a mandarlo si todavía lo quieren y toca *Marcar resuelta*.
- *Preparar*, *Marcar listo* y *Liberar* (con el interruptor prendido) funcionan igual sin internet: se guardan en la tablet y suben solos. La comanda también sale de la pantalla al quedar todo listo.
- *Recientes*, *Deshacer* y *Terminar comanda* necesitan internet. Sin internet, *Terminar comanda* se ve gris con «Sin conexión: márcala producto por producto o espera a que regrese la red»: *Preparar* y *Marcar listo* siguen funcionando. Desde la 2.25.85 hay una excepción: en una comanda que dice «Llegó tarde · revisa si ya se preparó», *Terminar comanda* funciona sin internet; deja listo lo pendiente y lo que se está preparando, y lo que espera su tiempo se queda.
- Si la red se cae justo al tocar *Terminar*, sale «No se pudo confirmar. Revisa el tablero cuando vuelva la red.»: no se sabe si se terminó. Cuando regrese el internet, mira el tablero o *Recientes* antes de volver a tocarlo.
- Si la caja libera sin internet y la pantalla de cocina tampoco le contesta por el WiFi del local, la hoja dice «Pendiente de sincronizar» y, si esa estación no tiene impresora, a los pocos segundos (menos de un minuto) dice «Esa estación no tiene impresora: revisa la configuración de impresoras.» (desde la 2.25.85, «Su pantalla no contesta. En cuanto la prendan, la comanda le llega sola.»): avisa a cocina. Desde la 2.25.85, al abrir esa pantalla le llega también lo que se liberó y el aviso se quita solo. Al volver la red se libera una sola vez.
- Si el negocio apaga el interruptor mientras la tablet de cocina está sin internet, lo que esa tablet libere ya no se acepta al volver la red: queda marcado para revisión y lo libera la caja.
