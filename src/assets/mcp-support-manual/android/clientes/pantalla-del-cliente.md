---
title: Qué ve el cliente en su pantalla y cómo se configura en el POS Android
description: La segunda pantalla enseña al cliente su compra y el total; puede ofrecerle algo más, pedirle calificación y propina, y se configura en Más.
product: android
category: clientes
task: pantalla-del-cliente
requiredPermissions: []
versionMin: 2.18.4
sourceRepo: avoqado-android
sourceRef: 84b7b77caade4e2526ac44b0e5a18d1041473909
keywords:
  - pantalla del cliente
  - segunda pantalla
  - el cliente no ve su total
  - el cliente elige la propina
  - calificación en la pantalla del cliente
  - no salen las estrellas
  - algo más en la pantalla
  - pantalla del cliente no detectada
  - no le llegó el código
  - código del kiosco
  - ya no quedan intentos
  - comprar paquete en el kiosco
  - compra confirmada
  - recibimos tu pago
---

## Antes de empezar

Sirve en aparatos con segunda pantalla para el cliente. En reposo dice «Bienvenido». Mientras cobras, el cliente ve *Tu compra* con su carrito y el *Total*, y al final «¡Gracias por tu compra!» (con un QR para su recibo cuando el cobro ofrece recibo).

## Pasos

1. En *Más*, toca *Ajustes* y luego *Pantalla del cliente* (dice «Detectada» o «No detectada»). Si tu POS ya tiene la pantalla de Ajustes nueva (con buscador), está en *Hardware y aparatos* y también directo en *Más*.
2. Prende «El cliente elige propina y calificación» sólo si el cliente alcanza a tocar la segunda pantalla: el cajero ve una espera mientras el cliente decide.
3. Si ese cobro pide propina, el cliente ve «¿Deseas dejar propina?», con porcentajes y *Sin propina*. Si pide calificación, ve 5 estrellas: ya pagado, junto a su ticket (desde la 2.25.88), o antes de cobrar.
4. Si el negocio tiene sugerencias al cobrar, el cliente ve «¿Algo más?»: toca *Agregar* para sumar el producto o *No, gracias*.
5. Con «Invertir pantallas», el cliente ve la pantalla grande y el cajero trabaja en la chica, si el equipo lo permite.

## Problemas frecuentes

- Si dice «No se detecta una segunda pantalla en este equipo.», los interruptores salen apagados: el aparato no tiene pantalla para el cliente.
- Si «Invertir pantallas» dice «Termina la venta en curso para poder cambiar de pantalla.», cobra o guarda la venta y vuelve a intentar.
- Las sugerencias de «¿Algo más?» se configuran en el panel, en *Promociones* › *Sugerencias al cobrar*.
- Prender la segunda pantalla no prende la propina ni la calificación: si el negocio no las pide en ese cobro, no salen. *Pedir calificación* se prende en *Más* › *Ajustes* › *Cobro* › *Propinas*. Con una sola pantalla no se piden estrellas.
- Antes de la 2.25.88 las estrellas salían antes de cobrar y el cajero esperaba. Desde esa versión salen ya pagado, con 5 se invita al cliente a Google (si el negocio puso su liga) y con 1 a 3 se le pregunta qué mejorar. Una venta sin internet no las pide. Tampoco salen, a propósito, al cobrar una mesa, una entrega o sólo un paquete de clases.
- Si el negocio agregó preguntas (hasta 2, en el panel: *Reseñas* › *Configuración*), salen debajo de la principal, cada una con sus estrellas; se mandan solas al contestarlas todas o a los 20 segundos. Si el cliente todavía no recibe lo que pagó, sale sólo la principal.
- «Kiosco de llegadas» (antes de la versión 2.25.86, «Kiosco de check-in») cambia la pantalla del cliente para que cada quien registre su llegada a su clase. Desde la versión que trae el código: la alumna toca su nombre y teclea el código de 2 dígitos que le llega por WhatsApp y por correo («Te mandamos un código al WhatsApp que termina en NN y a tu correo»). Tiene 3 intentos («Te quedan N intentos»). Si lo acierta, ve «¡Listo, Sofía! Cama 4»; si ya había llegado, «Ya habías registrado tu llegada». De la 2.25.47 a la 2.25.63 se registraba con un QR; antes, tocando su nombre en una lista.
- Si a la alumna no le llega el código, no hay internet («Sin conexión: no podemos mandarte el código. Pide que te registren en el mostrador») o se le acaban los intentos («Ya no quedan intentos. Pide que te registren en el mostrador»), la gerente la registra desde el POS. Si pide el código más de 3 veces, la pantalla le deja teclear el que ya le llegó: «Ya pediste el código 3 veces. Si te llegó, escríbelo aquí o pide que te registren en el mostrador». La coach no marca llegadas de alumnas en el kiosco.
- Desde la 2.25.65: la coach checa su propia entrada y salida en el kiosco: toca *Coach*, escribe su PIN y toca *Registrar* (guía «Checar entrada y salida de la coach en el kiosco de llegadas»).
- Desde la 2.25.65: *Comprar paquete* (al pie del kiosco) enseña los paquetes: la alumna elige uno, escribe su teléfono y paga escaneando el QR con su celular («Escanea para pagar»). Al terminar, su celular dice «Compra confirmada» con su folio. Además se le manda la confirmación por correo si dio su correo al pagar, y por WhatsApp si su teléfono ya estaba registrado en el negocio; si no le llegó, en el mostrador se ve si sus clases ya quedaron. Si sigue frente al kiosco, ahí ve «Compra confirmada» con el paquete, el folio, sus clases, la vigencia y el total; *Listo* regresa al inicio del kiosco y, si nadie lo toca, regresa solo a los 20 segundos.
- Si el celular dice «Recibimos tu pago. Tus clases se están registrando», el pago sí entró: que espere un momento o toque *Volver a revisar*. «No pudimos confirmar todavía» no quiere decir que no se cobró: que toque *Volver a revisar* en un momento. Si sigue igual, que pregunte en el mostrador con el teléfono con que compró: ahí se ve si sus clases ya quedaron. La referencia sólo sale en «Recibimos tu pago … Referencia XXXX».
- Desde la 2.25.65: en «Compra confirmada», *Imprimir ticket* sale sólo si el aparato tiene impresora integrada; al tocarlo dice «Se mandó a imprimir». Si falla: «No se pudo imprimir. Tu recibo está en tu celular».
