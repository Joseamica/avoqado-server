---
title: Cuando la comanda no sale en el POS Windows
description: Qué hacer cuando el POS Windows avisa que no salió la comanda de cocina, y cómo volver a imprimirla.
product: windows
category: impresoras
task: la-comanda-no-sale
requiredPermissions: []
sourceRepo: avoqado-android
sourceRef: f94ae8f3133e04b6e6307d104f693f8f7e70a968
keywords:
  - la comanda no sale
  - salió una comanda atrasada
  - comanda dice atrasada
  - salió en cocina algo que ya cancelé
  - se perdió la comanda al cerrar la app
  - no salió la comanda
  - impresora de cocina
  - reimprimir comanda
  - volver a imprimir
  - ya la canté
  - esa estación no tiene impresora
  - no tiene impresora pero tengo pantalla de cocina
  - liberar tiempo sale no tiene impresora
  - no sale reimprimir comanda
  - volver a imprimir pedido
  - no salió la comanda en el plano de mesas
  - ya no está pendiente la comanda
  - ver la que falta
  - hay otra comanda sin salir
  - falta también lo de
  - el gerente no se entera de que no sale la comanda
  - aviso de impresora en el panel
  - no imprime desde las
  - lo último que se supo de
  - pantalla de cocina minimizada
  - la pantalla de cocina no está conectada
  - en cuanto la prendan la comanda le llega sola
---

## Antes de empezar

El aviso «No salió la comanda de: …» dice qué no salió. Ese aviso no cancela la venta. Desde la 2.25.81 también sale en *Mesas* si ya regresaste al plano, y dice la mesa y los productos que trae.

## Pasos

1. Revisa que la impresora de esa estación esté encendida, con papel y conectada: por su cable a esta computadora o a la misma red del local.
2. Si el aviso trae *Volver a imprimir*, tócalo cuando la impresora esté lista. Puede repetir comandas que ya salieron: antes de tocarlo otra vez, pregunta en cocina qué les llegó.
3. Si ya le dijiste el pedido a la cocina, toca *Ya la canté*: esa comanda ya no se vuelve a intentar.
4. Si el aviso no trae *Volver a imprimir*, o para otra venta ya cobrada, en *Más* toca *Cuentas*, abre la cuenta y toca *Reimprimir comanda* (va marcada como reimpresión).
5. En una mesa, ábrela, ve a *Acciones* y toca *Volver a imprimir comanda* (va marcada como reimpresión).

## Problemas frecuentes

- Si aparece «Reintentando la comanda», el POS la está volviendo a intentar solo: no la reimprimas mientras tanto.
- *Cuentas* pide el permiso de ver pedidos: sin él, que reimprima la comanda alguien que lo tenga.
- Desde la 2.25.68, *Reimprimir comanda* no sale en *Cuentas* si el negocio no tiene cocina (ninguna estación que mande comanda ni impresora de cocina en esta caja): ahí sólo sale *Imprimir ticket*. Si el dueño acaba de agregar su primera cocina en el panel, el botón aparece después de la siguiente venta con productos o al volver a abrir la app.
- Si aparece «Esa estación no tiene impresora: revisa la configuración de impresoras.», no sale *Volver a imprimir*: esa estación necesita una impresora.
- Con una estación que sólo tiene pantalla de cocina, desde la 2.25.55 ya no sale «Esa estación no tiene impresora…» al mandar una ronda ni al liberar un tiempo si hay internet: la cocina lo ve en su pantalla. Si la caja no tiene internet y la pantalla de cocina tampoco le contesta por el WiFi del local, sí sale: en la cuenta como «No salió la comanda de: …» (se queda cerca de un minuto) y al liberar, en *Servicio y entregas*, a los pocos segundos. Desde la 2.25.85, en lugar de eso dice «Su pantalla no contesta. En cuanto la prendan, la comanda le llega sola.»: abre esa pantalla y la caja se la manda por el WiFi, también sin internet. Mientras tanto, avisa a cocina; al volver la red se manda una sola vez.
- Si la pantalla de cocina es una computadora con WINDOWS y su ventana de Avoqado está minimizada, cuenta como apagada: no recibe comandas ni avances, en un par de minutos las cajas dicen «La pantalla de cocina de … no está conectada a internet» y las comandas salen en papel (o, si esa estación no tiene impresora, la caja avisa). Ábrela: se pone al día en cuanto se ve. Taparla con otra ventana no la apaga.
- Desde la 2.25.81, si fallan varias, el aviso que estás leyendo no cambia solo: dice «Hay otra comanda sin salir.» y la siguiente sale al resolver ésa. Si aparece «Ya no está pendiente la comanda de: …» (en el plano o en *Cobrar*), esa ya salió o pasó de 8 horas: no la cantes sin preguntar en cocina. Toca *Ver la que falta* para ver la siguiente.
- Si el aviso dice «Falta también lo de: …», esa estación no tiene impresora y sus productos no vienen en la lista: abre la cuenta, mira cuáles son y avísale a esa estación.
- Tocar fuera del aviso sólo lo esconde: no la da por resuelta.
- Después de *Ya la canté* esa comanda ya no se imprime, pero si su estación tiene pantalla de cocina ahí sí sale (desde la 2.25.85, también al abrirla tarde y sin internet). Si ya la hicieron, que toquen *Terminar comanda* o *Listo*.
- Desde la 2.25.85, el gerente también lo ve en el panel web, arriba de cualquier página: «Cocina · no imprime desde las …», con las comandas que faltan y qué aparato lo reporta. Lo ve quien tiene el permiso de ver impresoras. Se quita solo, en uno o dos minutos, cuando salen o alguien toca *Ya la canté*. Si la impresora sí imprime lo de otras cajas, revisa que el aparato que lo reporta esté en la misma red. La lista puede incluir algo que ya cancelaron. No avisa de pedidos en línea ni de reparto, de vales de área ni de estaciones sin impresora.
- Si el panel dice «Lo último que se supo de …», hace más de 10 minutos que no hay noticias: apagaron ese aparato, cerraron sesión o no tiene internet, o es la computadora donde ves el panel la que se quedó sin internet (ahí se corrige solo al volver). Pregunta en cocina si ya salieron y toca *Quitar*.
- Si el aviso trae *Volver a imprimir*, esa comanda se vuelve a intentar sola y sale en cuanto la impresora responde. Desde la 2.25.81 no se pierde aunque cierren la app, apaguen el aparato o cambien la impresora: al volver sale una vez, con «ATRASADA · se pidió a las …» y la hora en que se pidió. Si la cocina ya tiene todo, toca *Ya la canté* para que no salga. Se guardan todas, de la más vieja a la más nueva, durante 8 horas; después, reimprímela desde *Cuentas* o desde la mesa.
- Desde la 2.25.81, si cancelaron un producto o toda la cuenta antes de que saliera la comanda, la hoja atrasada sale sin lo cancelado, o no sale si se canceló todo. El aviso en la pantalla puede seguir enlistándolo: si vas a cantarla, no menciones lo que ya cancelaron. Sin internet sale completa, y también puede salir algo que cancelaron en el primer minuto: avísale a la cocina.
- En una versión anterior a la 2.25.81, si cierran la app mientras insiste, la comanda puede no salir: reimprímela desde *Cuentas* o desde la mesa.
