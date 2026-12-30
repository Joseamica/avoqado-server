---
title: Asignar permisos y roles
description: Configura qué puede ver y hacer cada rol dentro del Dashboard.
product: dashboard
category: configuracion
featureCode: AVOQADO_SETTINGS
dashboardRoutes:
  - settings/role-permissions
  - team
roles:
  - OWNER
  - ADMIN
lastVerified: 2026-12-30
sourceRepo: avoqado-web-dashboard
popular: true
relatedArticles:
  - gestionar-miembros
  - configurar-datos-local
  - elegir-caja-de-un-aparato
keywords:
  - permisos y roles
  - cambiar permisos de un rol
  - le cambié el rol y sigue igual
  - no ve una sección
  - ve información de más
  - cerrar y volver a iniciar sesión
  - la mesera ve las ventas de otros
  - que cada quien vea sólo lo suyo
  - ocultar el historial de ventas al mesero
  - ver solo mis ventas en el POS
  - no me deja marcar un permiso
  - dice necesita
  - se apagó otro permiso solo
  - también se activará
  - los permisos cambiaron desde que la abriste
  - todos los permisos
  - administrar cajas
  - editar datos de la sucursal
  - gerente no puede cambiar el nombre del local
  - quitarle el panel a un empleado
  - que la cajera no entre desde la computadora
  - entrar al panel
  - que no vean el teléfono de mis clientes
  - ocultar teléfono y correo del cliente
  - teléfono oculto
  - permiso para cambiar el logo
  - permiso para cambiar la caja de un aparato
  - nivel de permisos
  - basico ampliado completo
  - dice personalizado
  - cambiar el nombre del rol
  - color del rol
  - no pudimos confirmar si se guardó
---

## Antes de empezar

Permisos y roles controla el alcance operativo de cada usuario. Antes de cambiar una regla, define qué tarea necesita hacer el equipo y qué información no debería ver. Evita usar permisos amplios para resolver un bloqueo temporal; es mejor ajustar el permiso exacto o revisar la asignación del miembro.

Los cambios afectan al local activo. Si una persona trabaja en varias sucursales, puede tener rol y permisos diferentes por cada una. Confirma siempre que estás en el venue correcto antes de guardar.

## Pasos

1. Abre **Configuración > Roles y permisos** y elige el rol.
2. Arriba, en **Nivel de permisos**, puedes elegir **Básico**, **Ampliado** o **Completo**: el nivel marca las casillas por ti y debajo las ves todas para ajustarlas. **Personalizar** no cambia nada: tú eliges cada casilla. Si lo marcado no es ningún nivel, dice **Personalizado.** y a cuál se parece.
3. Marca o desmarca los permisos que necesitas. Si un permiso depende de otro que está apagado, debajo verás **Necesita: …**. Al marcarlo aparece **También se activará …**: toca **Activar las dos** (o **Activar** si son más) para prender los dos, o **Cancelar**.
4. Si desmarcas un permiso que otros necesitan, verás **También se apagará … (la necesita)**: toca **Apagar las dos** (o **Apagar**) o **Cancelar**.
5. Si quieres cambiar el nombre, la descripción, el color o si **Aparece como vendedor en el punto de venta**, abre **Apariencia** en el mismo editor. **Color predeterminado** quita el color que tenía. Si ahí dice **No tienes permiso para ver el nombre ni la apariencia de los puestos.**, pídeselo a quien administra tu negocio; las casillas sí las puedes cambiar.
6. Toca **Guardar Cambios**. Se guarda todo junto (casillas y apariencia) o nada. Sólo se guarda lo que tú tocaste; lo demás del rol se queda como estaba.
7. Pide a la persona cerrar sesión o cambiar de usuario si no ve el cambio.
8. Abre **RH > Personas** para confirmar que la persona tenga el rol correcto.

## «Todos los permisos»

Con **Todos los permisos** prendido, el rol puede todo, incluidos los permisos nuevos que Avoqado agregue después. Para quitarle algo, primero apágalo: verás **Desde ahora este puesto no recibe solo los permisos nuevos de Avoqado**, todo se queda marcado y ya puedes desmarcar lo que no quieras antes de guardar.

## Que cada quien vea sólo su historial de ventas

De fábrica, todo el equipo ve en el POS y en la terminal el historial de ventas del negocio. Si no quieres que un rol (por ejemplo, Mesero) vea las ventas de los demás:

1. Abre **Configuración > Roles y permisos** y elige el rol.
2. En **Órdenes**, apaga **Ver el historial de ventas de todo el equipo (POS y terminal)** y guarda.
3. Pide a la persona cerrar sesión o cambiar de usuario para que tome el cambio.

Con el permiso apagado, en **Más › Cuentas** del POS y en **Pagos** de la terminal la persona sigue viendo las cuentas pendientes de todos, para poder cobrarlas, pero de las ya pagadas sólo las que tiene a su nombre o las que ella cobró. Los reportes, la caja y el panel web tienen sus propios permisos.

Quien hace reembolsos o reimprime tickets de cuentas de otros necesita conservar este permiso.

## «Entrar al panel (computadora)»

Decide quién abre Avoqado desde una computadora con su correo. Sin esta casilla la persona cobra igual en la caja y en la terminal; si intenta entrar al panel ve **Tu cuenta está activa** y a quién pedirle el permiso. Tampoco consulta el negocio conectando Claude o ChatGPT. Si se la quitas mientras lo tiene abierto, verá ese aviso la próxima vez que el panel consulte o guarde datos.

1. Abre **Configuración > Roles y permisos** y elige el rol.
2. En **Entrar al panel**, desmarca **Entrar al panel (computadora)** y guarda.

El dueño y el administrador siempre entran: en esos roles la casilla sale marcada y no se puede quitar. Cada sucursal decide por separado. En un negocio nuevo, Mesero, Cajero y Cocina empiezan sin ella; si tu negocio ya usaba Avoqado, todos la conservan hasta que tú la quites. Quien tiene un conjunto de permisos usa la casilla de su conjunto, no la de su rol.

## «Ver teléfono y correo del cliente»

En **Gestión de Clientes** está **Ver teléfono y correo del cliente**. Sin ella la persona ve el nombre del cliente y, en lugar del dato, **Teléfono oculto** o **Correo oculto**, en la caja, la terminal y el panel. Puede cobrar, ligar al cliente a la venta y mandarle su ticket sin ver a dónde llega. Para encontrarlo escribe su nombre, su teléfono completo, los últimos 4 dígitos o su correo completo.

En las reservas, las clases y los pedidos en línea el teléfono sí se ve, para poder llamarle al cliente.

Si al desmarcarla sale **… aparatos con una versión anterior de la app lo siguen mostrando**, esos aparatos todavía no saben ocultarlo: actualiza ahí la app. En iPad y iPhone todavía no se puede ocultar.

En un negocio nuevo, Mesero, Cajero y Cocina empiezan sin ella; si tu negocio ya usaba Avoqado, todos la conservan hasta que tú la quites.

## «Administrar cajas»

En **Cajón de efectivo** está **Administrar cajas**: deja elegir en qué caja cobra cada aparato (o **Ninguna**) desde la ficha del aparato, en **Dispositivos**. De fábrica lo tienen el gerente, el administrador y el dueño. Necesita **Ver terminales** (en **Gestión de TPV**), porque sin ella no se puede abrir la ficha del aparato: al prender **Administrar cajas** el editor prende las dos juntas. Abrir o cerrar la caja siguen con sus propios permisos. Sin él, en la ficha del aparato el renglón **Caja de este aparato** sale apagado con **Necesitas el permiso «Administrar cajas» para cambiarla.**

## «Editar datos de la sucursal»

En **Configuración de la sucursal** está **Editar datos de la sucursal**: deja cambiar el nombre, la dirección, el teléfono, el sitio web, el logo, la portada y los colores de la sucursal en **Configuración > Información de la sucursal**, también a un gerente. De fábrica lo tienen el administrador y el dueño. No necesita **Ver configuración de la sucursal**: con la casilla sola, la persona abre su sucursal y no ve las demás. El giro, el papel de la sucursal, las ventas, la zona horaria, el correo, borrar o suspender la sucursal y **Documentación** siguen siendo del dueño y del administrador.

## Problemas frecuentes

Si el usuario no ve una sección, revisa primero su rol y después el permiso del módulo. Si ve información de más, reduce permisos y valida si tiene acceso a otras sucursales. Si el cambio no aparece de inmediato, pide cerrar sesión, borrar filtros o recargar el Dashboard. Si la pantalla no aparece, tu usuario no tiene permiso administrativo suficiente. Si **Revertir a Predeterminados** dice **Se apaga: Entrar al panel (computadora) · Ver teléfono y correo del cliente.**, ese rol los conserva de antes y al revertir los pierde.

Si al guardar sale **Recarga la página: los permisos cambiaron desde que la abriste.**, otra persona (o tú en otra pestaña) cambió ese rol mientras lo editabas. Toca **Recargar**, revisa cómo quedó y vuelve a hacer tu cambio. Si sale **Recarga la página: este puesto ya se guardó con la versión nueva de «Roles y permisos».**, también toca **Recargar**. Si sale **No pudimos confirmar si se guardó: se perdió la conexión o el servidor no contestó.**, toca **Recargar** para ver cómo quedó; si no quedó, vuelve a hacer tus cambios. No vuelvas a guardar sin recargar. Si sale **No se puede quitar «…»: lo necesita «…». Quita las dos.** (con los nombres de los permisos como los ves en la pantalla), toca **Apagar las dos**, el botón junto al aviso, para quitar ambos.

## Buenas prácticas de seguridad

Asigna el menor permiso posible. OWNER y ADMIN deben reservarse para responsables de operación, pagos, configuración o equipo. MANAGER puede servir para supervisión diaria; CASHIER, WAITER, HOST y VIEWER deben usarse para tareas acotadas. Revisa permisos después de cambios de puesto, bajas de personal o apertura de nuevas sucursales.

Documenta cambios sensibles: quién pidió el ajuste, qué permiso se cambió y por qué. Esto ayuda a explicar accesos en auditorías internas o cuando alguien reporta que ya no puede entrar a una sección.

## Cuándo pedir ayuda

Contacta soporte si un permiso guardado no se respeta, si un rol aparece sin opciones esperadas o si un usuario conserva acceso después de retirarlo. Incluye correo del usuario, sucursal, rol esperado, permiso afectado y captura de la configuración.
