---
title: Cobrar sin internet en la terminal
description: Qué se puede cobrar sin conexión en la terminal: el efectivo se guarda en la terminal y se envía solo.
product: tpv
category: cobro
task: cobrar-sin-internet
requiredPermissions:
  - payments:create
money: true
versionMin: 2.11.1
sourceRepo: avoqado-tpv
sourceRef: cb62f4208915c9dc88c00924cc3c95457542f871
deviceTested: 2026-11-18
keywords:
  - sin internet
  - sin conexión
  - sin red
  - offline
  - pagos pendientes
  - pagos fallidos
  - cobro aprobado por subir
  - falta subir lo cobrado
  - subiendo lo cobrado
  - la tarjeta pasó y en la caja dice que no
  - la terminal no cobra con tarjeta porque Avoqado no contesta
  - franja naranja sin internet
  - sin conexión con avoqado
  - dice que no hay caja abierta y sí está abierta
  - pago rápido apagado sin internet
  - ticket pendiente después de cobrar en efectivo
  - no sale el código QR del cobro en efectivo
  - email y whatsapp apagados en el recibo
  - se queda en registrando pago en efectivo
  - el registro quedó en cola
---

## Antes de empezar

Sin internet la terminal puede cobrar en efectivo. Arriba sale una franja: «Sin internet» si la terminal no tiene internet, o «Sin conexión con Avoqado» si tiene internet pero Avoqado no contesta. Las dos dicen «Lo cobrado se guarda y sube solo». Desde la versión siguiente a la 2.25.1, si hay una tarjeta aprobada que todavía no sube, ahí mismo lo dice: «Cobro aprobado de … por subir: no lo cobres otra vez». En versiones anteriores dice «Sin conexión a internet».

## Pasos

1. Escribe el monto como siempre con *Pago rápido* y avanza hasta *Forma de pago* (en versiones anteriores, *Método de pago*).
2. Toca *Efectivo*.
3. En *Confirmar pago en efectivo*, toca *Confirmar*.
4. Si se ve el recibo, el cobro quedó guardado en la terminal y se envía solo cuando vuelve la conexión.

## Problemas frecuentes

- Si arriba sale «Cobro aprobado de … por subir: no lo cobres otra vez» (con «Sin internet», «Sin conexión con Avoqado», «1 pago pendiente», «Falta subir lo cobrado» o «Subiendo lo cobrado»), la tarjeta sí pasó, aunque la caja diga que quedó sin confirmar: no la cobres otra vez, ni con tarjeta ni en efectivo. Sube solo al volver la conexión y el aviso se quita. Si ya la cobraste otra vez, haz el reembolso del segundo cobro.
- Si «Registrando pago en efectivo...» tarda, Avoqado no contesta: espera sin salir. Desde la versión siguiente a la 2.25.1 son menos de 30 segundos; en anteriores, un minuto o más.
- Si al terminar un cobro en efectivo dice «Ticket pendiente» (PAX), «El registro quedó EN COLA» (Nexgo) o el cuadro del código QR sale vacío, el cobro quedó guardado: no lo cobres otra vez. Desde la versión siguiente a la 2.25.1, deja esa pantalla a la vista: al volver la conexión sale solo el código QR con *Correo* y *WhatsApp*. En versiones anteriores, búscalo en *Pagos*.
- Si *Pago rápido* sale apagado con *Abre la caja primero* (en la versión 2.25.1 y anteriores, *Sin conexión*), falta abrir la caja y se puede sin internet: toca *Caja* y *Abrir caja*, y el botón se prende.
- En la PAX, si sale «Sin conexión con el servidor.» con «No se pudo confirmar que la caja esté abierta. Intenta de nuevo cuando regrese la conexión.», el cobro no se hizo: cóbralo cuando regrese la conexión.
- En la PAX, si al cobrar con *Tarjeta* sale «Sin conexión con el servidor: no se cobró.», la tarjeta no se cobró. Si abajo dice «¿Cobrar en efectivo?», toca *Cobrar en Efectivo*, o *Reintentar* cuando regrese la conexión. Si dice «Vuelve a mandar el cobro cuando regrese la conexión.», ese cobro lo mandó el punto de venta: toca *Cancelar* y vuelve a mandarlo desde ahí. En versiones anteriores salía «No hay caja abierta» aunque la caja estuviera abierta: revisa la conexión, no hace falta abrir otra caja.
- Si después de quedarse sin internet sale «Este cobro ya se cerró. Pídele al POS que lo vuelva a enviar.», la tarjeta no se cobró: toca *Cancelar* y vuelve a mandar el cobro desde el punto de venta.
- En la PAX, sin red *Tarjeta* sale apagada con «Necesita internet. Cobra en efectivo; la venta se guarda en la terminal.». Si la conexión se cae justo al tocar *Tarjeta* y sale «Sin conexión a internet.» con «¿Cobrar en efectivo?», toca *Cobrar en Efectivo*.
- En la Nexgo puede salir «Sin conexión con el servidor.» con «Puedes cobrar en efectivo. Tarjeta y cripto vuelven cuando regrese la conexión.».
