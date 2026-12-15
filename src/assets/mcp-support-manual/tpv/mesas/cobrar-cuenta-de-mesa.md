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
sourceRef: ffc947becb850cb0e7ec1b4d99758f2c7318bd94
deviceTested: 2026-11-18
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
---

## Antes de empezar

En la cuenta de la mesa, *Pagar* sale cuando ya se envió algo a cocina, y se prende cuando no queda nada por enviar.

Abajo de las rondas, la cuenta enseña *Subtotal*, cada descuento con lo que de verdad rebaja, los cargos por servicio, la *Propina* que ya dejaron en un abono y *Total*; si ya hubo un abono, también *Ya pagado* y *Restante*. Los renglones siempre suman el *Total*. *Pagar* dice lo que falta. En versiones anteriores la cuenta sólo enseña las rondas: los descuentos se ven al tocar *Pagar*.

## Pasos

1. En la cuenta de la mesa, toca *Pagar*.
2. En *Cómo dividir el cobro*, deja *Cuenta completa* o elige *Monto personalizado*, *Partes iguales* o *Por producto* (en versiones anteriores, *Por artículo*).
3. Monto personalizado: escribe el *Monto a cobrar*. Partes iguales: ajusta *Dividir entre* y *Cobrando*. Por producto: marca los productos.
4. Si pagan en efectivo y dejan propina, escríbela en pesos en *Propina (opcional)*.
5. Toca *Efectivo* o *Tarjeta*. Con efectivo sale *Cobro registrado*: toca *Cerrar*. Con tarjeta, cobra como siempre. Si la cuenta quedó en $0.00, toca *Cerrar cuenta ($0.00)*.
6. Si queda algo por cobrar: después del efectivo se ve en *Restante*; después de la tarjeta, toca *Continuar pagando* y luego *Pagar* otra vez.

## Problemas frecuentes

- Si toda la cuenta quedó regalada (por ejemplo, con *Cortesía* de toda la cuenta), *Pagar* dice *Pagar · $0.00*: tócalo, revisa los productos y toca *Cerrar cuenta ($0.00)*. Sale *Cuenta cerrada* y la mesa queda libre.
- En versiones anteriores a la 2.21, con *Tarjeta* no se cobra lo escrito en *Propina (opcional)*: esa casilla es para el efectivo.
- En versiones anteriores a la 2.21, al cobrar la cuenta en partes, lo escrito en *Propina (opcional)* se queda después de un cobro en efectivo y el siguiente cobro en efectivo lo vuelve a sumar: antes de cobrar la siguiente parte, revisa que la propina esté como debe.
- *Por producto* sólo se cobra con tarjeta: el botón de efectivo dice *Efectivo no disponible*.
- Si la mesa la atiende otro mesero y el negocio sólo deja cambiar su cuenta a quien la atiende, *Pagar* sólo sale a quien tiene permiso para cobrar cualquier mesa.
- En la Nexgo, si la división no es *Cuenta completa*, sale «División no disponible en este equipo — cobra el total o usa efectivo».
- Si un descuento dice «Fija: viene del cobro de vales» y su *Quitar* sale en gris (en versiones anteriores, un botón − en gris), al tocar el renglón aparece «Rebaja fija»: «Esta rebaja quedó fija al cobrar los vales y no se quita desde la caja. Si hay que cambiarla, avisa a un encargado.». Toca *Entendido*: esa rebaja no se quita desde la terminal. En versiones anteriores a la 2.22.1, el botón se ve activo y al tocarlo sale «Este descuento quedó fijo al cobrar los vales y no se quita desde la caja…».
- Si en *Cobrar* no aparece *Cerrar cuenta ($0.00)* (la terminal tiene una versión anterior), una cuenta que quedó en $0.00 por una cortesía de toda la cuenta no se puede cerrar desde la terminal: *Efectivo $0.00* no responde y sale *Tarjeta no disponible*. Ciérrala desde el POS (tablet), si el negocio lo tiene, o actualiza la terminal.
- Al tocar *Cerrar cuenta ($0.00)* sale «La cuenta cambió: revísala antes de cerrarla. No se cerró.»: alguien agregó algo a la cuenta. Revisa la lista; si todo sigue en $0.00, toca *Cerrar cuenta ($0.00)* otra vez.
- Sale «El servidor no contestó. Toca «Cerrar cuenta ($0.00)» otra vez: no se cierra dos veces.»: tócalo otra vez; no se cierra dos veces. Si después sale «Esta cuenta ya está cerrada.», ya quedó cerrada y la mesa está libre.
- Al tocar *Cerrar cuenta ($0.00)* sale «Abre la caja antes de iniciar otra venta.» o «La caja todavía se está abriendo en el servidor. Intenta en unos segundos.»: abre la caja (o espera unos segundos con conexión) y vuelve a tocarlo.

- Si la cuenta dice «El detalle de esta cuenta no está disponible; el total sí.», sólo enseña *Total*, *Ya pagado* y *Restante*, sin descuentos ni *Quitar*: los importes sí son los buenos. Cobra como siempre; si hay que quitar un descuento, vuelve a abrir la cuenta o hazlo desde el panel.
- Si *Monto a cobrar* sale en rojo con «Usa pesos con hasta dos decimales, por ejemplo 12.50», el monto tiene más de dos decimales y el botón queda en $0.00: corrígelo (por ejemplo, 12.50 en lugar de 12.505).

## Sin internet

- Sin conexión, el botón dice *Tarjeta no disponible* y la cuenta se queda abierta: cobra en *Efectivo*.
- Una cuenta en $0.00 sólo se cierra con conexión: sin internet (o con el wifi conectado pero sin salida a internet) sale «Esta cuenta está en $0.00: ciérrala cuando vuelva la conexión.» y el botón queda en gris.
- Si el efectivo se cobró sin conexión, sale *Cobro guardado*: el cobro quedó guardado en la terminal. Cuando vuelva el internet, regresa al inicio y abre *Mesas* para que se envíe.
- Mientras ese efectivo no llega al sistema, la cuenta lo enseña aparte, en *Efectivo por confirmar*, y *Restante* y *Pagar* ya lo descuentan: no lo vuelvas a cobrar. Mientras no se envía, sale «Esta mesa tiene un cobro sin sincronizar: cóbrala cuando se sincronice.» y no se cobra otra parte de esa cuenta. Cuando llega, el renglón se va y queda en *Ya pagado*. Si sale «Esta mesa tiene un cobro por revisar: un gerente lo resuelve en «Acciones rechazadas» antes de cobrarla otra vez.», el sistema no aceptó ese cobro: el renglón se va, *Restante* vuelve a lo de antes y un gerente lo resuelve en *Acciones rechazadas*.
