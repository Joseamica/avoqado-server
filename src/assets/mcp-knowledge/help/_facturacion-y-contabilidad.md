---
title: Cómo funciona la facturación CFDI y la contabilidad
description: Sí, Avoqado factura. Tu cliente se factura solo con su ticket, tú le facturas desde el panel y la factura global sale sola. También, qué hace la contabilidad.
category: general
featureCode: CFDI
keywords:
  - avoqado factura
  - puedo facturar con avoqado
  - mi cliente quiere factura
  - dónde se factura mi cliente
  - factura
  - facturar
  - facturacion
  - cfdi
  - sat
  - timbrar
  - timbrado
  - csd
  - rfc
  - global
  - nomina
  - contabilidad
  - contador
  - poliza
  - polizas
  - balanza
  - conciliacion
  - bancaria
  - banco
  - iva
  - diot
  - isr
  - deducir
  - gastos
  - fiscal
roles:
  - OWNER
  - ADMIN
lastVerified: 2026-12-26
---

## ¿Avoqado factura?

Sí. Avoqado emite facturas del SAT (CFDI 4.0) con el plan Premium. Hay tres formas:

**Tu cliente se factura solo.** La liga del ticket que recibe al pagar lo lleva directo a facturarse; en el ticket impreso es el código QR. Toca **Facturar mi cuenta**, llena su RFC y sus datos fiscales, y toca **Generar factura**. Le llega por correo y ahí mismo la descarga en PDF y XML. Solo puede facturar su propia venta y dentro del mismo mes fiscal.

**Se la haces tú.** En el panel, abre **Facturación > Facturas** y toca **Nueva factura**. Busca la venta, toca **Facturar** en su renglón, llena los datos del cliente y toca **Emitir factura**.

**Factura global.** Las ventas que nadie facturó individualmente se agrupan en una factura global a "Público en general". No duplica ingresos: solo entra lo que no se facturó aparte. Sale sola cada día, semana, quincena, mes o bimestre, si la prendes.

### Para empezar a facturar necesitas

1. Plan Premium activo en el local.
2. RFC y régimen fiscal del emisor, y su código postal. Se dan de alta en **Facturación > Configuración**, en **Emisores**, con **Nuevo emisor**.
3. Tu **CSD** vigente (los archivos .cer y .key que te da el SAT). Se sube ahí mismo, con **Subir CSD**.
4. Prender lo que quieras usar, en la misma página, en **Comercios**: **Facturación activa**, **Autofactura** (para que tu cliente se facture solo) e **Incluir en global**. Para lo que cobras sin terminal y para los comercios que no agregues ahí (también una terminal nueva), la autofactura y la factura global se prenden al editar tu RFC en **Emisores**.
5. Para que también se facturen las ventas en efectivo, edita tu RFC y prende **Facturar ventas en efectivo**. Viene apagado.

Si a tu cliente no le sale **Facturar mi cuenta**, revisa los puntos 3, 4 y 5. Y para saber qué te falta a ti, abre **Contabilidad > Preparación fiscal**.

**Cancelar o reembolsar.** La factura se cancela en **Facturación > Facturas** con su motivo del SAT. Un reembolso se ampara con una nota de crédito, sin cancelar la factura.

**Nómina.** En **Contabilidad > Nómina** calculas el sueldo neto de tu equipo y registras su póliza. El ISR y el IMSS son una estimación: revísalos con tu contador. Avoqado todavía no timbra los recibos de nómina ante el SAT: eso lo hace tu contador.

## Contabilidad

**En todos los planes:** ventas, devoluciones, ingreso neto y propinas (no son ingreso).

**Con Premium**, en el menú **Contabilidad**:

- **Pólizas** de cada venta, cobro, comisión y gasto, y tu catálogo de cuentas con el código del SAT.
- **Balanza**, estado de resultados y balance general por periodo.
- **Gastos:** los registras o subes el XML de tu proveedor.
- **Conciliación con IA** (desde el plan Pro): subes tu estado de cuenta y compara los depósitos del banco con lo que Avoqado te depositó.
- **Impuestos:** IVA, DIOT, estimado de ISR y contabilidad electrónica.
- **Cierre de mes**, para que nada se mueva después de entregárselo a tu contador.

Avoqado sólo ve el dinero que pasa por Avoqado: terminal, efectivo registrado en la caja y ligas de pago. Si además cobras en otro sistema, el total de tu negocio será mayor, y eso no es un error.
