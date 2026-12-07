---
title: Bloqueo de pantalla con PIN en el POS Windows
description: Haz que el POS Windows se tape y pida PIN cuando nadie lo toca; cada quien vuelve a entrar con su propio PIN.
product: windows
category: personal
task: bloqueo-de-pantalla
requiredPermissions: []
versionMin: 2.25.67
sourceRepo: avoqado-android
sourceRef: b3d0fe4c33bdd8d543f4a2f337b198ba0219dff3
keywords:
  - bloqueo de pantalla
  - se bloquea la pantalla
  - pantalla bloqueada
  - se tapa la pantalla
  - pide PIN
  - me pide PIN
  - no me deja entrar
  - olvidé mi PIN
  - PIN incorrecto
  - PIN equivocados espera
  - por ahora sólo entra
  - quitar el bloqueo
  - apagar el bloqueo
  - cerrar sesión
---

## Antes de empezar

Viene apagado y está en todos los planes. Sólo un administrador o propietario lo prende, lo apaga o le cambia el tiempo, desde el POS o desde el panel (Dispositivos › el aparato › *Seguridad*); los demás lo ven sin poder moverlo. Se tapa sólo la ventana de la caja que usa el personal: la pantalla del cliente y el kiosco nunca se tapan.

## Pasos

1. Para prenderlo: en *Más*, abre *Ajustes* y, en *Este aparato*, *Bloqueo de pantalla*. Prende *Bloquear la pantalla con PIN* y elige en *Se bloquea después de* 1, 2, 5 o 10 min.
2. Si arriba sale «El bloqueo de pantalla está prendido: escribe tu PIN para activarlo en este aparato», da clic en *Escribir PIN*, escribe tu PIN y da clic en *Activar*. Desde ahí el aparato ya se tapa.
3. Si nadie la toca ese tiempo, la caja se tapa con «Pantalla bloqueada» y «Escribe tu PIN». No se tapa con un cobro abierto, una ventana abierta, una cuenta con abono o la máquina de efectivo cobrando.
4. Quien tiene la sesión (la pantalla dice «Ahora está a nombre de …») escribe su PIN con clics o con el dedo y da clic en *Entrar*: sigue donde estaba.
5. Otra persona puede escribir su propio PIN y dar clic en *Entrar*: el aparato queda a su nombre y con sus permisos, igual que con *Cambiar usuario*.
6. Para salir del todo, da clic en *Cerrar sesión*, abajo; siempre está a la vista.

## Problemas frecuentes

- Con la caja tapada, el teclado de la computadora y la pistola no hacen nada (tampoco Esc ni los atajos): el PIN se escribe en el teclado de la pantalla.
- Si aparece «PIN incorrecto», vuelve a escribirlo.
- Si aparece «3 PIN equivocados: espera … s», espera a que acabe la cuenta: mientras, no entra nadie, tampoco quien tiene la sesión.
- Si aparece «Por ahora sólo entra …: hay 1 operación sin enviar» (o «… operaciones sin enviar»), sólo quien tiene la sesión puede entrar; las demás personas, cuando esas operaciones se manden.
- Desde la versión 2.25.74, si al dar clic en *Cerrar sesión* hay cambios de reservas sin subir, la app primero los manda («Subiendo cambios de reservas…», hasta 8 segundos). Si no pudo, sale «Sincronización pendiente» con «Sin conexión: hay 1 cambio de reservas por subir…» («Todavía se está subiendo…» si sigue en camino, o «No se pudo subir…» si el servidor no lo aceptó todavía; mientras sube, la pantalla de bloqueo no acepta PIN; si a los 8 segundos sigue subiendo, quien cerró la sesión sí puede volver a entrar, pero otra persona ve «Por ahora sólo entra …: hay 1 operación sin enviar» y *Cambiar usuario* dice «Hay 1 operación sin enviar…» hasta que suban): da clic en *Reintentar* cuando vuelva el internet y, si ya subieron, se cierra la sesión. En una versión anterior sale «Hay 1 operación offline pendiente…» sólo con *Entendido*: se destraba al volver a conectar el aparato a la red o al reiniciar la app.
- Desde la versión 2.25.74, mientras haya cambios de reservas guardados sin internet que todavía no se mandan (confirmar, llegada, cancelar…), sólo puede entrar la persona que tiene la sesión, igual que con una venta sin enviar: otra persona ve «Por ahora sólo entra …: hay 1 operación sin enviar» en la pantalla de bloqueo y *Cambiar usuario* dice «Hay 1 operación sin enviar…». Se destraba sola cuando suben; lo que pasa a *Operaciones por revisar* ya no frena.
- Si nadie recuerda el PIN, da clic en *Cerrar sesión* y entra con correo y contraseña. El PIN de cada persona lo cambia un administrador en el panel, en el equipo; con internet ya sólo sirve el nuevo.
- Si un producto quedó en el carrito sin cobrar, la caja sí se tapa; al volver a entrar, el carrito sigue igual.
- Si sale «Para activar el bloqueo en este aparato necesitas un PIN: pídeselo a un administrador», quien tiene la sesión no tiene PIN y el aparato no se tapa hasta que tenga uno.
- Si sale «Vuelve a iniciar sesión con tu contraseña en este aparato para activar el bloqueo», da clic en *Cerrar sesión* y entra con correo y contraseña.
- Si sale «Sólo un administrador o propietario puede cambiarlo. Pídeselo, o lo cambian desde el DASHBOARD.», tu rol no puede mover el ajuste.
- Si al minimizar la caja el candado se esconde, vuelve a aparecer al regresar a ella.
- Si después de entrar otra persona la computadora regresa a iniciar sesión, entra con correo y contraseña.

## Sin internet

- La caja se tapa igual, y quien tiene la sesión entra con su PIN aunque no haya internet.
- Otra persona ve «Sin conexión · por ahora sólo entra …» (si el servidor tarda, después de unos segundos de espera): que entre quien tiene la sesión, o espera a que vuelva internet.
- Prender, apagar o cambiar el tiempo necesita internet: sin él sale «Sin conexión: este ajuste se cambia con internet.». Activar el bloqueo con *Escribir PIN* también: «Sin conexión: para activar el bloqueo se necesita internet.».
