# Estado actual y objetivo de Operaciones

## Context

Revisión estática del 1 de diciembre de 2026 sobre `dev`, backend `06f90e0` y frontend `db43674`. Las conclusiones describen el código y las migraciones del checkout. La verificación funcional queda en las [tareas](tasks.md).

Fuentes de negocio. [Iteración 2 — Propuesta v1.1, secciones 2.1, 2.2, 2.4 y 3](https://docs.google.com/document/d/1iGA8jkFND8OUgubo2g258tEWx7d83WQ0M0ZoH2zzs4Y/edit?tab=t.4dpkptljkhr1#heading=h.zcgl6z6a2eo4). [Iteración 2 — Preguntas y definiciones](https://docs.google.com/document/d/1RugfgT8Q9NMDpS_y4c3CA1h_nut22LwDwDe7WnKqBm0). Se usaron las respuestas vigentes del segundo documento para interpretar edición, saldo, entregas y traslados.

## Goals / Non-Goals

Evaluar alta, consulta y acciones posteriores de cada operación. El vínculo con reposición entra por su capacidad de originar una compra o un traslado. El circuito administrativo general del pedido, el dashboard y la administración de roles pertenecen a otros alcances.

## Comparación por flujo

| Flujo | Estado en el checkout | Objetivo de Iteración 2 y brecha |
| --- | --- | --- |
| Compra | Alta centralizada con autor del tenant. Recepciones iniciales o diferidas por sucursal, historial por línea y pagos independientes. | La compra pertenece al negocio y el PDV corresponde al ingreso de stock. Falta actualizar el costo de reposición cuando se consolida la compra y emitir un remito numerado por recepción. El formulario exige un número de remito externo incluso para una compra que queda pendiente. |
| Venta, entrega y cobro | Admite consumidor final, impacto inicial parcial o cero, entregas y cobros posteriores. El impacto inicial descuenta sin comprobar existencias. La entrega posterior sí valida stock y actualiza un acumulado por línea. | Con cuatro unidades se pueden vender diez pendientes y entregar hasta cuatro, tanto en el alta como después. Falta aplicar la misma regla en ambos caminos y guardar cada entrega con su propio remito. |
| Venta, precios | El motor calcula el descuento general de categoría aunque la evaluación se haga sin cliente. El formulario permite descuento general y carga unitarios. | Para consumidor final, calcular desde el precio base del PDV sin sumar descuentos de categoría. Para un cliente, respetar descuentos preestablecidos y permitir modificar el descuento general. Verificar la regla en la consolidación y definir cómo se trata la edición de unitarios. |
| Traslado | El alta descuenta origen y suma destino en la misma transacción. Exige acceso a ambas sucursales al crear y marca impacto inmediatamente. Puede incluir un débito por flete. | Crear desde un origen asignado, despachar desde origen y recibir desde destino. Entre los dos pasos, el stock está en tránsito. Mantener ambos costos de reposición. Las diferencias se regularizan con ajustes trazables. |
| Movimiento financiero independiente | Permite ingresos y egresos en cuentas, con descripción y sucursal de carga. El tipo actual modifica dinero. El débito actual suma un delta al saldo sin validar el resultado. | Impedir débitos que dejen saldo negativo. La propuesta describe una operación no comercial que puede restar stock o saldo y un ajuste que puede sumar o restar ambos recursos. Queda por acordar el uso de cada tipo y su presentación. |
| Ajuste | El alta reconoce cuatro tipos y carece de un flujo de ajuste con historial de operación. | Incorporar ajuste de stock o dinero con dirección, motivo libre, autor y trazabilidad. |
| Presupuestos y edición | Alta directa de compra y venta. Existe cancelación protegida por el primer impacto y se conserva el historial de pagos. Las rutas de Operaciones carecen de edición y conversión de presupuestos. | Presupuestar compra o venta con numeración propia, editar, eliminar y convertir. Habilitar edición y baja de operaciones consolidadas sin impactos. Definir la semántica de la baja. |
| Numeración, impresión y documentos | El detalle muestra el UUID abreviado. Compra y venta permiten cargar referencias externas. Los pagos están en `operacion_cuenta`. Las recepciones de compra se guardan en `compra_recepcion` y las entregas de venta quedan acumuladas. | Número visible de operación e impresión del detalle. Numeración propia para presupuestos y un remito o comprobante PDF por movimiento, con estado de stock y dinero independiente. |
| Reposición | Desde el pedido se puede iniciar una compra. El avance de recepción se calcula con las unidades efectivamente recibidas en el PDV solicitante. | Agregar creación de traslado desde pedido y su vínculo persistente. Definir el efecto de recibir un traslado sobre el avance del pedido. |
| Cuentas financieras | Son del tenant. Hay alta, edición y consulta de movimientos. El esquema y las rutas revisadas carecen de desactivación explícita. | Desactivar una cuenta conservando el historial y excluirla de nuevos impactos. La autorización se aplica al tenant y, para operaciones con stock, al PDV correspondiente. |

Evidencia. [Alta, separación de impactos y pagos](../../../src/repositories/operacion.repository.ts#L554), [validación de entrega posterior](../../../src/repositories/operacion.repository.ts#L697), [entrega inicial, traslado y ajuste de saldo](../../../src/repositories/operacion.repository.ts#L1401), [validación de sucursales](../../../src/controllers/operacion.controller.ts#L415), [motor de descuentos](../../../src/services/descuento-engine.service.ts#L253), [rutas de operaciones](../../../src/routes/operacion.routes.ts), [cuentas](../../../src/routes/cuenta-financiera.routes.ts), [cambio de compras centralizadas](../compras-centralizadas-y-bloqueo-operaciones/design.md) y [puntos de entrada de frontend](../../../../casa-segura-frontend/openspec/changes/alinear-operaciones-iteracion-2/design.md).

## Decisions

Propuesta técnica para revisión.

1. El alta comercial y la confirmación de stock o dinero tienen momentos independientes. Confirmar un movimiento persiste su detalle, aplica el impacto y bloquea los cambios comerciales en una transacción. El alta puede solicitar la aplicación inmediata cuando el flujo lo admite. Reutilizar el camino de validación para entregas iniciales y diferidas.
2. Conservar las recepciones y los pagos existentes como evidencia. Identificar la cabecera de cada movimiento y sus líneas de stock o cuentas, con actor, fecha, alcance e identificador estable. Los acumulados pueden servir para consulta de pendientes. Las referencias de factura y remito de terceros conservan identidad propia.
3. Adoptar una transición explícita para despacho y recepción. El backend valida la sucursal que puede realizar cada acción. La confirmación debe soportar reintentos sin duplicar el impacto ni el número. Definir cuándo se debita el flete antes de cerrar el contrato del traslado.
4. Mantener el UUID en vínculos y URLs. Usar los números secuenciales para búsqueda y documentación. Definir la serie de compras sin PDV y las series de los documentos antes de diseñar la numeración.
5. Incorporar validación transaccional del saldo por cuenta y del stock por producto y PDV. Un error conserva los datos previos de la operación, el saldo, el stock y el historial. La creación y conversión de presupuestos deben reutilizar las validaciones que correspondan a la confirmación comercial.

## Risks / Trade-offs

- Una entrega inicial y otra posterior pueden competir por el mismo inventario. Agrupar cantidades por producto y sucursal y validar sobre el estado bloqueado.
- Actualizar el costo en compras pendientes puede afectar el margen y la cotización del catálogo. Definir moneda, vigencia y reglas de edición y baja antes de implementar.
- Los datos anteriores tienen granularidad desigual. El último cambio de stock de una venta y el total acumulado solo prueban un resumen histórico. Las cuentas de un pago pueden requerir una decisión sobre qué se considera un comprobante.

## Migration Plan

Validar con datos representativos en una base local desechable antes del despliegue. Preservar IDs y saldos históricos. Identificar como históricos los traslados cuyo impacto de origen y destino ya ocurrió, sin reproducirlo. Completar referencias históricas cuando exista evidencia suficiente y conservar los acumulados anteriores cuando falte el detalle. Tratar la evolución de esquema, las rutas y la interfaz como un despliegue coordinado.

## Contrato implementado

- La baja es una cancelación que conserva el registro. Se puede editar una compra, venta o traslado pendiente hasta el primer impacto. La edición verifica la revisión y conserva el número y el PDV de origen. Un presupuesto convertido conserva su propio número y el vínculo con la operación resultante.
- Los números usan una serie por tenant y PDV para operaciones y presupuestos, con series centrales para las compras. Los remitos y comprobantes tienen series separadas por tenant. Un pago repartido genera un comprobante con una línea por cuenta. Se importan los pagos y las recepciones históricas con detalle verificable. Las recepciones antiguas sin identificador y las entregas acumuladas permanecen como historial disponible.
- La compra centralizada actualiza el costo base en la moneda registrada. Si el renglón trae ARS y USD, se toma ARS. Se conservan los costos específicos por PDV. Una edición sin impactos actualiza el costo según el renglón editado. La cancelación conserva el último costo registrado.
- En consumidor final se propone el precio base efectivo del PDV. Se puede ingresar un unitario para esa venta. Con cliente, el servidor aplica la cascada de descuentos y admite un descuento general adicional.
- El despacho aplica la salida y el débito de flete en la misma transacción. La recepción acredita todas las unidades despachadas. Las diferencias se corrigen con un ajuste que referencia el traslado. Un pedido se computa como atendido por las cantidades efectivamente recibidas en su sucursal.
- El ajuste exige motivo y admite stock o dinero con ambas direcciones. Se conserva el movimiento financiero independiente existente y se agrega la salida de stock. El alta de movimientos y ajustes conserva la atribución a un PDV autorizado. Las cuentas pertenecen al tenant. Se conservan las cuentas desactivadas y sus movimientos. Los egresos que dejarían un saldo negativo se rechazan, incluidos los de cuentas con un saldo negativo previo.

El detalle devuelve elegibilidad de edición, baja, conversión, impactos, despacho y recepción. Los errores por stock o saldo insuficiente devuelven 409 con `STOCK_INSUFICIENTE` o `SALDO_INSUFICIENTE`. Los datos PDF se autorizan en el detalle y se vuelven a consultar al descargar desde la interfaz.
