---
title: Cobrar la cuenta de una mesa en la terminal
description: Cobra la cuenta de una mesa completa o dividida en partes iguales, por monto o por producto, en efectivo o con tarjeta, desde la terminal.
product: tpv
category: mesas
task: cobrar-cuenta-de-mesa
requiredPermissions:
  - payments:create
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
versionMin: 2.13.2
sourceRepo: avoqado-tpv
sourceRef: 29d612cc09fd1f27d399c9a201c22e5553b867f3
deviceTested: 2026-12-18
keywords:
  - cobrar mesa
  - pagar la cuenta
  - dividir la cuenta
  - partes iguales
  - pagar por separado
  - cuenta de la mesa
  - no me deja quitar el descuento
  - quitar en gris
  - rebaja fija
  - cuenta en cero
  - cortesía de toda la cuenta
  - no puedo cerrar la mesa
  - cerrar cuenta en 0
  - no sale el descuento en la cuenta
  - por qué cobra menos
  - la cuenta no cuadra con los productos
  - efectivo por confirmar
  - el detalle de esta cuenta no está disponible
  - monto a cobrar en rojo
  - me pide tarjeta dos veces
  - tengo que elegir tarjeta otra vez
  - tarda en pedir la tarjeta
  - sincronizando cuenta
  - se borró la propina
  - toco efectivo y no responde
  - se cobró sola la mesa en efectivo
  - la cuenta cambió
  - no se pudo confirmar la cuenta
  - ya se cobró en otro aparato
  - cobrar desde la mesa
  - calcular el cambio
  - cuánto cambio doy
  - con cuánto paga
  - cobrar sin importe
  - no sale cobrar en la mesa
  - la mesa dice restante
  - partes iguales cobra diferente a cada quien
  - cada persona paga menos
  - faltan por pagar
  - no me deja marcar un producto
  - por producto sale otro precio
  - el último paga menos por producto
  - el descuento no se reparte
  - imprimir el ticket de la mesa
  - el botón ya trae la propina
  - no sale por producto en la Nexgo
  - sólo faltan por cobrar
  - la mesa dice sin subir
  - esta cuenta ya está cobrada
  - volver a mesas
---

## Antes de empezar

En la cuenta de la mesa, *Cobrar $…* (en versiones anteriores, *Pagar*) sale cuando ya se envió algo a cocina. Si queda algo por enviar, abajo dice «Para cobrar, primero envía o quita lo nuevo.».

Abajo de las rondas, la cuenta enseña *Subtotal*, cada descuento con lo que de verdad rebaja, los cargos por servicio, la *Propina* que ya dejaron en un abono y *Total*; si ya hubo un abono, también *Ya pagado* y *Restante*. Los renglones siempre suman el *Total*. *Cobrar* dice lo que falta. En versiones anteriores la cuenta sólo enseña las rondas: los descuentos se ven al tocar *Pagar*.

## Pasos

1. En *Mesas*, toca la mesa y luego *Cobrar $…*: dice lo que falta. Dentro de la cuenta es el mismo botón (en versiones anteriores, *Pagar*).
2. En *Cómo dividir el cobro*, deja *Cuenta completa* o elige *Monto personalizado*, *Partes iguales* o *Por producto* (en versiones anteriores, *Por artículo*).
3. Monto personalizado: escribe el *Monto a cobrar*. Partes iguales: ajusta *Dividir entre* y *Cobrando*. Por producto: marca los productos.
4. Si dejan propina, escríbela en pesos en *Propina (opcional)*: los botones de cobro ya la suman. Con tarjeta puedes dejarla vacía: la elige el cliente, si la pantalla de propina está encendida.
5. Toca *Efectivo* o *Tarjeta*. Con efectivo sale *Cobro registrado*: toca *Imprimir ticket* si lo quieren en papel, y luego *Listo* (en versiones anteriores, *Cerrar*). Con tarjeta, la terminal la pide.
6. Si queda algo por cobrar: después del efectivo dice «Falta cobrar $…»; después de la tarjeta, toca *Continuar pagando* y luego *Cobrar* otra vez.

## Problemas frecuentes

- Los botones *Efectivo* y *Tarjeta* dicen lo que se va a cobrar ya con la propina, y debajo de *Propina (opcional)* sale «Se cobran $… con la propina». En versiones anteriores dicen la cuenta sola.
- Tocas varias veces seguidas y *Efectivo*, *Cobrar $…* o *Enviar ronda* no responden: es a propósito, para que un toque de más no cobre ni mande la ronda. Suelta un momento y toca una sola vez.
- Debajo de *Monto a cobrar* sale «Sólo faltan $… por cobrar»: escribiste más de lo que se debe, y los botones cobran sólo lo que falta. Si te dieron más, usa *Calcular el cambio*.
- El cliente paga con un billete más grande: en lugar de *Efectivo*, toca *¿Le dieron más? Calcular el cambio*. Toca el billete o escribe *Otro monto*, mira el *Cambio* y toca *Cobrar $…*. El recibo en pantalla repite cuánto recibiste y el cambio. En la caja sólo queda lo cobrado. Mientras el teclado está abierto esa opción se esconde: ciérralo y sale. En versiones anteriores no existe.
- Al tocar la mesa, el botón dice *Cobrar* sin importe: la terminal no ha confirmado cuánto falta, porque no tiene conexión o le falta enviar algo de esa cuenta. Dentro de la cuenta también dice «El total no incluye lo que está por sincronizar.». Tócalo: adentro sale lo que falta. Si ahí sale «Sin conexión: esta mesa se cobra cuando vuelva la conexión.», espera a que vuelva el internet y toca *Reintentar*.
- Al tocar la mesa sólo sale *Ver cuenta*, sin *Cobrar*: hay productos sin enviar, la mesa tiene varias cuentas (toca la que vas a cobrar), no falta nada por cobrar, tu puesto no puede cobrar mesas de otro mesero o la terminal tiene una versión anterior.
- En el plano o en la lista, la mesa dice *Restante*: ya tiene un abono y ese importe es lo que falta, no la cuenta completa.
- Con efectivo sale «La cuenta cambió: ahora falta $…. Revisa antes de cobrar.»: otra caja cobró o cambió la cuenta en ese momento. No se cobró. Si estaba abierta *¿Con cuánto paga?*, se cierra sola. Revisa *Restante* y cobra otra vez.
- Sale «Mesa de …: tu puesto no puede cobrar mesas de otro mesero.»: la cuenta la atiende otra persona, o se la acaban de pasar. Que la cobre ella o un encargado.
- Sale «No se pudo cargar la cuenta: toca Reintentar.»: la terminal no alcanzó a leer la cuenta. Toca *Reintentar*.
- Después de *Tarjeta* sale *Forma de pago*: hay algo que elegir, como dos cuentas de cobro o meses sin intereses. Elige y toca *Tarjeta*. En versiones anteriores esa pantalla sale siempre: toca *Tarjeta* otra vez.
- Si toda la cuenta quedó regalada (por ejemplo, con *Cortesía* de toda la cuenta), en lugar de *Cobrar* sale *Cerrar cuenta* (en versiones anteriores, *Pagar · $0.00*): tócalo, revisa los productos y toca *Cerrar cuenta ($0.00)*. Sale *Cuenta cerrada* y la mesa queda libre.
- En versiones anteriores a la 2.21, con *Tarjeta* no se cobra lo escrito en *Propina (opcional)*: esa casilla es para el efectivo.
- En versiones anteriores a la 2.21, al cobrar la cuenta en partes, lo escrito en *Propina (opcional)* se queda después de un cobro en efectivo y el siguiente cobro en efectivo lo vuelve a sumar: antes de cobrar la siguiente parte, revisa que la propina esté como debe.
- Al cobrar con tarjeta, o con *Efectivo* en *Forma de pago*, regresa a *Cobrar* con «La cuenta cambió: ahora falta $…. Revisa antes de cobrar.»: otra caja cobró o cambió la cuenta mientras el cliente calificaba o elegía la propina. No se cobró nada. Toca *Entendido*, revisa *Restante* y cobra otra vez. En versiones anteriores, el *Efectivo* de *Forma de pago* no lo revisa: antes de tocarlo, confirma que nadie más esté cobrando esa mesa.
- Al tocar *Efectivo* en *Forma de pago* sale «Revisando la cuenta…» y después la pregunta *Confirmar pago en efectivo* con lo que se debe. Si la pregunta se quita sola y vuelve a salir «Revisando la cuenta…», otra caja cambió la cuenta: espera a que termine y lee otra vez el importe. Mientras no toques *Confirmar*, no se cobra nada; si la pantalla se apagó antes, toca *Efectivo* otra vez.
- En lugar de los botones de cobro sale «Esta cuenta ya está cobrada.», «Esta cuenta se canceló.» o «Esta cuenta se juntó con otra.» con *Volver a Mesas*: la cerraron desde otro aparato. No se cobró nada aquí. Si se juntó, cóbrala en la otra mesa.
- Sale «Esta cuenta ya se cobró en otro aparato: no se cobró otra vez.»: la cuenta ya está pagada. Toca *Entendido*; no hay nada más que cobrar.
- Sale «No se pudo confirmar la cuenta con el servidor: no se cobró con tarjeta. Revisa la conexión e intenta de nuevo»: la terminal no alcanzó a revisar la cuenta y no pidió la tarjeta. Toca *Tarjeta* otra vez o cobra en *Efectivo*.
- Si te regresas sin cobrar, lo escrito en *Propina (opcional)* sigue ahí. Si ya se intentó cobrar la tarjeta, escríbelo otra vez. En versiones anteriores se borra al regresar.
- En la PAX con versiones anteriores, antes de pedir la tarjeta sale «Sincronizando cuenta…» unos 14 segundos: es normal, espera y no vuelvas a tocar.
- Cada parte de la cuenta se puede cobrar con una división distinta: por ejemplo, alguien paga lo suyo *Por producto* y lo que falta se divide en *Partes iguales*.
- *Partes iguales* recuerda cuántas personas faltan: después de cobrar una parte, *Dividir entre* cambia a *Faltan por pagar* y todas pagan lo mismo (puede variar un centavo). Cuando falta una sola, pasa a *Cuenta completa*. Si la tarjeta se rechaza, esa persona sigue contando como que falta.
- Si a media división sales al plano de mesas, cierras la aplicación, u otro aparato cobra o devuelve algo de esa cuenta, *Partes iguales* empieza de nuevo: en *Dividir entre* pon sólo a las personas que faltan por pagar.
- Cada persona paga menos que la anterior en *Partes iguales*: la terminal tiene una versión anterior, que en cada cobro vuelve a dividir lo que falta entre todas. Después de cobrar una parte, baja *Dividir entre* a las personas que faltan, y a la última cóbrale con *Cuenta completa*.
- La terminal aprobó una tarjeta y la cuenta sigue debiendo lo mismo: no vuelvas a cobrar la tarjeta y avisa a soporte.
- En *Por producto*, un producto dice *Cortesía* y $0.00 y no se puede marcar: está regalado y nadie lo paga. En versiones anteriores sale a su precio: no lo marques, o se lo cobras al cliente.
- En *Por producto*, un producto sale a otro precio que el del menú, con «Cada precio ya trae su parte de los descuentos y cargos de la cuenta.»: es correcto. Cada quien paga lo suyo ya con su parte, y entre todos suman lo que se debe. En versiones anteriores sale a su precio completo: si la cuenta tiene un descuento, el primero paga de más y el último de menos. Ahí divide con *Monto personalizado* o *Partes iguales*, o actualiza la terminal.
- En *Por producto* sale «Se cobra sólo lo que falta de la cuenta.»: alguien ya pagó una parte sin marcar productos, o hay otro cobro de esa cuenta en proceso. El botón cobra menos que la suma de lo marcado, y es correcto: es todo lo que falta.
- *Por producto* sólo se cobra con tarjeta: *Efectivo* sale apagado y abajo lo dice (en versiones anteriores, *Efectivo no disponible*).
- Si la mesa la atiende otro mesero y el negocio sólo deja cambiar su cuenta a quien la atiende, *Cobrar* sólo sale a quien tiene permiso para cobrar cualquier mesa.
- En la Nexgo, con *Partes iguales* o *Monto personalizado* sale «Tarjeta: sólo cobra la cuenta completa» (en versiones anteriores, «Tarjeta: división no disponible en este equipo — cobra el total o usa efectivo»): cobra esa parte en *Efectivo*. *Por producto* no sale en la Nexgo; en versiones anteriores sí sale, pero ahí no se puede cobrar.
- Si un descuento dice «Fija: viene del cobro de vales» y su *Quitar* sale en gris (en versiones anteriores, un botón − en gris), al tocar el renglón aparece «Rebaja fija»: «Esta rebaja quedó fija al cobrar los vales y no se quita desde la caja. Si hay que cambiarla, avisa a un encargado.». Toca *Entendido*: esa rebaja no se quita desde la terminal. En versiones anteriores a la 2.22.1, el botón se ve activo y al tocarlo sale «Este descuento quedó fijo al cobrar los vales y no se quita desde la caja…».
- Si en *Cobrar* no aparece *Cerrar cuenta ($0.00)* (la terminal tiene una versión anterior), una cuenta que quedó en $0.00 por una cortesía de toda la cuenta no se puede cerrar desde la terminal: *Efectivo $0.00* no responde y sale *Tarjeta no disponible*. Ciérrala desde el POS (tablet), si el negocio lo tiene, o actualiza la terminal.
- Al tocar *Cerrar cuenta ($0.00)* sale «La cuenta cambió: revísala antes de cerrarla. No se cerró.»: alguien agregó algo a la cuenta. Revisa la lista; si todo sigue en $0.00, toca *Cerrar cuenta ($0.00)* otra vez.
- Sale «El servidor no contestó. Toca «Cerrar cuenta ($0.00)» otra vez: no se cierra dos veces.»: tócalo otra vez; no se cierra dos veces. Si después sale «Esta cuenta ya está cerrada.», ya quedó cerrada y la mesa está libre.
- Al tocar *Cerrar cuenta ($0.00)* sale «Abre la caja antes de iniciar otra venta.» o «La caja todavía se está abriendo en el servidor. Intenta en unos segundos.»: abre la caja (o espera unos segundos con conexión) y vuelve a tocarlo.

- Si la cuenta dice «El detalle de esta cuenta no está disponible; el total sí.», sólo enseña *Total*, *Ya pagado* y *Restante*, sin descuentos ni *Quitar*: los importes sí son los buenos. Cobra como siempre; si hay que quitar un descuento, vuelve a abrir la cuenta o hazlo desde el panel.
- Si *Monto a cobrar* sale en rojo con «Usa pesos con hasta dos decimales, por ejemplo 12.50», el monto tiene más de dos decimales y el botón queda en $0.00: corrígelo (por ejemplo, 12.50 en lugar de 12.505).

## Sin internet

- Sin conexión, *Tarjeta* sale apagada y abajo dice «Tarjeta: necesita conexión» (en versiones anteriores, *Tarjeta no disponible*): cobra en *Efectivo*. Si la cuenta no alcanzó a cargar, en lugar de todo sale «Sin conexión: esta mesa se cobra cuando vuelva la conexión.» con *Reintentar*.
- Una cuenta en $0.00 sólo se cierra con conexión: sin internet (o con el wifi conectado pero sin salida a internet) sale «Esta cuenta está en $0.00: ciérrala cuando vuelva la conexión.» y el botón queda en gris.
- Si el efectivo se cobró sin conexión, sale *Cobro guardado*: el cobro quedó guardado en la terminal. Cuando vuelva el internet, regresa al inicio y abre *Mesas* para que se envíe.
- En el plano, esa mesa dice *Sin subir* en lugar de su importe hasta que el cobro sube.
- Mientras ese efectivo no llega al sistema, la cuenta lo enseña aparte, en *Efectivo por confirmar*, y *Restante* y *Cobrar* ya lo descuentan: no lo vuelvas a cobrar. Mientras no se envía, sale «Esta mesa tiene un cobro sin sincronizar: cóbrala cuando se sincronice.» y no se cobra otra parte de esa cuenta. Cuando llega, el renglón se va y queda en *Ya pagado*. Si sale «Esta mesa tiene un cobro por revisar: un gerente lo resuelve en «Acciones rechazadas» antes de cobrarla otra vez.», el sistema no aceptó ese cobro: el renglón se va, *Restante* vuelve a lo de antes y un gerente lo resuelve en *Acciones rechazadas*.
