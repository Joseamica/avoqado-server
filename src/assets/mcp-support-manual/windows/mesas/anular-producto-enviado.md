---
title: Cancelar o dar de cortesía un producto ya enviado en el POS Windows
description: Quita de la cuenta de una mesa un producto que ya se mandó a cocina, o déjalo sin cobrar, desde Mesas en el POS Windows.
product: windows
category: mesas
task: anular-producto-enviado
requiredPermissions:
  - orders:void
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
deviceTested: 2026-12-30
sourceRepo: avoqado-android
sourceRef: c9b9967f45cb40796b6a55daf2e25a2322d682c1
keywords:
  - cancelar un producto
  - quitar un producto que ya se mandó
  - anular producto
  - anular un platillo
  - borrar un producto de la mesa
  - el cliente cambió de parecer
  - cambiar una bebida ya enviada
  - se mandó a cocina por error
  - no puedo quitar un producto enviado
  - cortesía de un producto de la mesa
  - no reimprime la ronda sin internet
  - la cocina sigue viendo un producto anulado
  - producto anulado en la pantalla de cocina
  - sale tachado en la cocina
  - anular producto no se activa
  - cancelar producto
  - anular cuenta
  - producto cancelado en la pantalla de cocina
  - papel de cancelado en la cocina
---

## Antes de empezar

Es para productos que ya están guardados en la cuenta de una mesa en *Mesas*: los que se enviaron a cocina y también los que la terminal guardó en la cuenta. Cancelar un producto pide el permiso de cancelar productos y la cortesía el de dar cortesías; de fábrica los traen gerente, administrador y dueño. Lo que todavía está en tu carrito, sin enviar, no pasa por aquí.

## Pasos

1. En *Mesas*, toca la mesa ocupada para abrir su cuenta. Si la ventana está angosta, toca antes *Ver cuenta* (en versiones anteriores, *Ver cheque*).
2. Toca el producto que ya se envió.
3. En *Motivo*, elige uno, por ejemplo «El cliente cambió de parecer». *Cancelar producto* (en versiones anteriores, *Anular producto*) se activa al elegir el motivo.
4. Toca *Cancelar producto*: sale de la cuenta y el total baja. Si aparece «Producto cancelado — …», quedó.
5. Para dejarlo en la cuenta sin cobrarlo, en vez de cancelar toca *Dar de cortesía*.
6. Si aparece el teclado del PIN, un gerente escribe su PIN para autorizarlo.

## Problemas frecuentes

- *Esc* cierra la ventana sin cancelar nada, y *Enter* no cancela: se cancela con un clic en el botón.
- Si *Cancelar producto* sale en gris con «Es el único producto de la cuenta. Para quitarlo usa «Cancelar cuenta», o manda primero lo que lo reemplaza y luego cancélalo.»: agrega y envía primero el producto nuevo, o cancela la cuenta completa.
- Si *Cancelar producto* sale en gris con «Es parte de una promoción y no se cancela suelto…», ese producto es una pieza de un combo: dalo de cortesía o cancela la cuenta completa.
- Si *Cancelar producto* sale en gris con «Esta cuenta ya tiene pagos registrados…», o aparece «Esta cuenta ya está pagada…», la cuenta ya tiene un cobro: no se cancela. Si hay que devolver dinero, alguien con permiso hace un *Reembolso*.
- En la pantalla de cocina el producto cancelado no desaparece: en unos segundos aparece con «CANCELADO» en rojo (en versiones anteriores, «ANULADO»), el producto tachado y «Cancelado», sin botones, y ya no cuenta como pendiente. Una pantalla de cocina con una versión anterior a la 2.25.55 lo muestra como «ANULADO · …» sin tachar. En una comanda sencilla la cocina la quita con *Listo*; con tiempos, sale sola cuando lo demás está listo.
- Con tiempos, si era lo último que faltaba, la comanda se queda tachada hasta que la cocina toca *Enterado* (o 12 horas). En versiones anteriores se quitaba sola: si ya lo estaban preparando, avísales.
- Si esa estación sale en papel, sale una hoja «Mesa 5 · CANCELADO» con el producto, también al cancelar la cuenta de una mesa. No sale si lo cancelas desde la terminal, el panel o *Cuentas*, ni en versiones anteriores: avisa a cocina. Si aparece «No salió la comanda de: …» con «CANCELADO», díselo tú y toca *Volver a imprimir*; la caja también insiste sola. Con «No se pudo avisar a cocina de lo cancelado…» ya no insiste: díselo tú. Si el encabezado dice «Enviado a la cocina» pero la cocina no lo recibió, pudo guardarlo la terminal sin mandarlo: revisa con cocina.
- Un producto que ya es cortesía no se abre al tocarlo.

## Sin internet

- Si la pantalla de cocina está sin internet, sigue viendo el producto como pendiente hasta que vuelva su internet: mientras, avisa a cocina.
- Sin internet el botón *Cancelar producto* no se ve en gris: al tocarlo aparece «Sin conexión — cancelar un producto enviado necesita internet; se habilita al volver la señal» y no se canceló: hazlo cuando vuelva la conexión. La cortesía de un producto enviado también necesita internet.
- Si aparece «Sin conexión: no supimos si el producto se canceló…», la red se cortó a media cancelación: cuando vuelva, revisa la cuenta antes de cancelarlo otra vez.
- «Mesa 5: No se pudo confirmar. Revisa la cuenta», en el plano: saliste de la mesa antes de que el servidor contestara. No se guarda para después: abre la mesa y, si el producto sigue igual, hazlo otra vez. Si dijo que no, sale el motivo. Una versión anterior del POS no avisaba.
- Sin internet, *Volver a imprimir comanda* no saca lo que ya se envió, porque otra caja pudo cancelar algo: aparece «Sin conexión: lo que ya se envió no se puede reimprimir porque otra caja pudo cambiarlo; se podrá al volver el internet.». Sí sale una ronda que esta caja mandó y que el servidor todavía no le confirma. Reimprime lo demás cuando vuelva la conexión; si la cocina lo necesita ya, díctaselo. Si aparece «Esta ronda se acaba de confirmar…» o «Una ronda de esta caja todavía no tiene confirmación del servidor…», lo que faltó sale al volver a tocar *Volver a imprimir comanda* cuando se confirme.
