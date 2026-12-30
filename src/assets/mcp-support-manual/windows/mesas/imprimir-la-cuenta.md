---
title: Imprimir la cuenta de una mesa antes de cobrar en el POS Windows
description: Saca en papel la cuenta de la mesa para que el cliente vea cuánto debe, antes de cobrarle, en el POS Windows.
product: windows
category: mesas
task: imprimir-la-cuenta
requiredPermissions:
  - tables:read
  - orders:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - imprimir la cuenta
  - imprimir precuenta
  - pre cuenta
  - me piden la cuenta
  - ticket antes de cobrar
  - imprimir cuenta de la mesa
  - sacar la cuenta para el cliente
  - el cliente quiere ver cuanto debe
  - no imprime la cuenta de la mesa
  - el boton de imprimir cuenta sale en gris
  - cuenta con abono
  - precuenta sin internet
---

## Antes de empezar

Sí. La cuenta impresa dice *PRECUENTA*: no cobra ni cierra la mesa. Sale en la impresora de tickets de esta caja. Trae sólo lo que ya se envió a cocina.

## Pasos

1. En *Mesas*, toca la mesa. Si tienes productos nuevos, toca primero *Enviar*: lo que no se ha enviado no sale en el papel.
2. En la pestaña *Cuenta*, toca el botón de la impresora, a la izquierda de *Pagar*. Si la ventana está angosta, toca antes *Ver cuenta*.
3. También puedes desde la pestaña *Acciones*, con *Imprimir cuenta*.
4. O sin abrir la mesa: en *Mesas*, deja presionado el botón del mouse sobre la mesa y toca *Imprimir cuenta*.

## Si ya dieron un abono

El papel trae *Ya pagado* y *Por pagar* como estaba la cuenta al imprimirla. Antes de cobrar, mira *Por pagar* en la pantalla y confirma que nadie le haya cobrado aparte, por ejemplo con *Pago rápido* en la terminal: ese cobro no sale en esta cuenta. Puedes imprimirla las veces que quieras.

## Problemas frecuentes

- El botón sale en gris: tócalo y te dice por qué.
- «No hay impresora de tickets en esta caja. Agrégala en Más › Impresoras y cajón.»: esta caja no tiene impresora de tickets. La de cocina no sirve para esto.
- «Todavía no hay nada enviado a cocina, así que no hay cuenta que imprimir.»: toca *Enviar* y vuelve a intentarlo.
- «Esta mesa tiene cambios sin sincronizar: la precuenta sale cuando se sincronicen.»: espera a que suba lo pendiente. No captures otra vez los productos.
- «Esta mesa tiene un cambio que el servidor rechazó: …»: un gerente lo resuelve en *Operaciones por revisar* y después ya sale.
- «La cuenta se está actualizando. Intenta en un momento.»: espera unos segundos y tócalo otra vez.
- «Esta cuenta ya está finalizada. No se imprime la precuenta.»: ya se cobró o se canceló. Si quieres el ticket del cobro, búscalo en *Ventas* (si tu puesto tiene «Ventas»).
- «No se pudo imprimir: …»: revisa que la impresora esté prendida y con papel.

## Sin internet

No sale: el POS lee la cuenta del servidor para que el importe sea el correcto. Dice «La cuenta no se pudo leer del servidor: la precuenta sale cuando vuelva la conexión.» o «La cuenta todavía no se puede leer del servidor. Sin conexión no se imprime la precuenta.» Mientras, enséñale al cliente la cuenta en la pantalla. Con internet lento, toca una vez y espera el aviso «Precuenta impresa».
