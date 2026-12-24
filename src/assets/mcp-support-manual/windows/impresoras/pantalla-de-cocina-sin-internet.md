---
title: Cuando la pantalla de cocina no está conectada a internet en el POS Windows
description: Qué hacer cuando el POS Windows avisa arriba que una pantalla de cocina no está conectada a internet o no se alcanza por el WiFi.
product: windows
category: impresoras
task: pantalla-de-cocina-sin-internet
requiredPermissions: []
featureCode: KITCHEN_DISPLAY
gateKind: FEATURE
versionMin: 2.25.54
sourceRepo: avoqado-android
sourceRef: 7439ca8460f0b659f28fe074c753f55b96c72d58
keywords:
  - la pantalla de cocina no está conectada
  - pantalla de cocina sin internet
  - no está conectada a internet
  - no se alcanza por el wifi
  - franja naranja de la pantalla de cocina
  - no llegan las comandas a la pantalla
  - la pantalla de cocina no recibe comandas
  - ya no avisa no salió la comanda
  - comanda de respaldo pantalla sin conexión
  - llegó tarde revisa si ya se preparó
  - prendí tarde la pantalla de cocina
  - la pantalla de cocina no trae las comandas de antes
  - su pantalla no contesta
---

## Antes de empezar

Con internet en la caja, arriba puede salir la franja naranja «La pantalla de cocina de … no está conectada a internet» (con varias, «Las pantallas de cocina de … no están conectadas a internet»). Quiere decir que esa pantalla lleva más de un minuto sin pedir sus comandas por internet. Lo más común: está cerrada, su aparato está apagado o no tiene internet.

No es al instante: puede tardar unos 2 minutos en salir o en quitarse. Puede salir junto a otro aviso, separados por « · ».

## Pasos

1. En la caja, lee en la franja de qué estación es la pantalla. Mientras se arregla, avisa a cocina de palabra lo que mandes a esa estación.
2. En el aparato de esa pantalla, abre el POS y en *Más* toca *Pantalla de cocina* (esa entrada pide el permiso de actualizar pedidos).
3. Si sale «¿Qué estación es esta pantalla?», elige la estación de esa pantalla, la que nombra la franja.
4. Déjala abierta y a la vista. Cerrada, con el aparato apagado, con el POS en segundo plano (en una tablet) o con su ventana minimizada (en una computadora), esa pantalla no pide sus comandas.
5. Si en esa pantalla sale un aviso que empieza con «Sin conexión» o «Sin internet», ese aparato no tiene internet: revisa su red.
6. Regresa a la caja: la franja se quita sola cuando la pantalla vuelve a pedir sus comandas.

## Problemas frecuentes

- Si la pantalla ya está abierta y la franja sigue, revisa que arriba del tablero diga el nombre de esa estación: abierta en otra estación no cuenta para la de la franja. Si dice otra, toca el engrane y *Cambiar de estación*.
- Si arriba sale «La pantalla de … no se alcanza por el WiFi» (con varias, «Las pantallas de … no se alcanzan por el WiFi»), la caja y esa pantalla no se encuentran en la red del local: deja la pantalla abierta y conecta los dos aparatos a la misma red (no a la de invitados). Se quita con la primera comanda que esa pantalla reciba por el WiFi.
- Si la del WiFi sale con un POS Windows instalado con el ZIP (el que se abre con Iniciar.bat), no desde la Microsoft Store, puede ser el firewall de Windows. La primera vez que inicias sesión, Windows pregunta por «OpenJDK Platform binary»: marca «Redes privadas» y «Redes públicas» y da «Permitir acceso».
- Si alguien le dio «Cancelar» a esa pregunta, Windows lo dejó bloqueado: en Panel de control, Firewall de Windows Defender, «Permitir una aplicación…», busca «OpenJDK Platform binary» (o «javaw») de la carpeta de Avoqado y marca Privada y Pública.
- Mientras una pantalla no se alcanza por el WiFi, las comandas de una estación que sólo tiene pantalla (sin impresora) salen en papel de respaldo, con el encabezado «RESPALDO · …», si la caja tiene dónde imprimirlas: que cocina trabaje con el papel. Desde la 2.25.85, al abrir esa pantalla la caja le manda sola, también sin internet, lo que no recibió en las últimas 8 horas (menos lo que se cierra con un solo *Listo* y ya salió en papel). En una versión anterior, lo que salió en papel puede ya no aparecer en la pantalla.
- Desde la 2.25.85, si en la pantalla una comanda dice «Llegó tarde · revisa si ya se preparó», se pidió cuando esa pantalla no estaba; trae la hora en que se pidió. Si ya la hicieron con el papel, toca *Terminar comanda* (o *Listo*); si no, prepárala.
- Con internet, cuando la comanda de una estación que sólo tiene pantalla no llega por el WiFi ni sale en papel, la caja ya no avisa «No salió la comanda de: …» en cada orden: la venta ya está en el servidor y la pantalla la toma de ahí. Sí sigue avisando si falla una impresora, si se quedó sin papel otra estación que no es sólo pantalla, si la venta se cobró sólo en parte (en las versiones más nuevas, sólo si lleva vales por área) o si la caja no ha podido confirmar con el servidor que esa estación tiene pantalla.
- Que no salga ninguna franja no quiere decir que la pantalla esté conectada: la de internet no sale sin internet en la caja ni en una sesión sin el permiso de ver pedidos.

## Sin internet

- Sin internet en la caja, la franja «… no está conectada a internet» no sale: la caja no puede saberlo. Arriba sale «Sin conexión — …».
- Si esa franja agrega «Las comandas de … salen en papel si la pantalla no contesta», son las estaciones que sólo tienen pantalla: su comanda les llega por el WiFi del local o, si la pantalla no contesta, sale en papel de respaldo. Desde la 2.25.85 sólo lo agrega si esta caja tiene en qué imprimirlas.
- Sin internet, si la comanda de una estación no llega a su pantalla por el WiFi ni sale en papel, la caja sí avisa «No salió la comanda de: …». Desde la 2.25.85, si a esa estación sólo le falta su pantalla, agrega «Su pantalla no contesta. En cuanto la prendan, la comanda le llega sola.»: ábrela en el mismo WiFi que la caja. Le llega en unos segundos, también sin internet, y el aviso se quita solo.
