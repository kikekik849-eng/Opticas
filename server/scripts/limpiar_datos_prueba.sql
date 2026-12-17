-- Limpieza de datos para pruebas desde cero.
-- IMPORTANTE: exporta primero una copia completa desde DBeaver.
-- Conserva sucursales, usuarios, roles, módulos, permisos y categorías base.
-- Elimina ventas, existencias, compras, rutas, movimientos y demás registros operativos.
-- DELETE mantiene la estructura y no reinicia los AUTO_INCREMENT de los IDs.
-- Los folios de notas sí vuelven al prefijo de sucursal + 00001 porque ventas queda vacía.

USE opticas_app;

SET FOREIGN_KEY_CHECKS = 0;
START TRANSACTION;

DELETE FROM auditoria_eventos;
DELETE FROM auditoria_respuestas;
DELETE FROM auditoria_secciones;
DELETE FROM auditorias_operativas;
DELETE FROM caja_cierres;
DELETE FROM caja_movimientos;
DELETE FROM cajas;
DELETE FROM articulos_sucursales;
DELETE FROM catalogo_micas;
DELETE FROM clientes;
DELETE FROM compra_detalles;
DELETE FROM compras;
DELETE FROM estado_operacion_sucursal;
DELETE FROM etiquetas_guardadas;
DELETE FROM existencias;
DELETE FROM gastos;
DELETE FROM medicamentos_detalle;
DELETE FROM movimientos_inventario_detalles;
DELETE FROM movimientos_inventario;
DELETE FROM ordenes_taller;
DELETE FROM productos_detalle;
DELETE FROM articulos;
DELETE FROM marcas;
DELETE FROM modelos;
DELETE FROM proveedores;
DELETE FROM retiros_caja;
DELETE FROM ruta_detalles;
DELETE FROM ruta_eventos;
DELETE FROM rutas;
DELETE FROM servicios_sucursales;
DELETE FROM servicios_catalogo;
DELETE FROM sessions;
DELETE FROM taller_eventos;
DELETE FROM venta_devoluciones_bancarias;
DELETE FROM venta_detalle_recetas;
DELETE FROM venta_detalles;
DELETE FROM venta_pagos;
DELETE FROM ventas;

COMMIT;
SET FOREIGN_KEY_CHECKS = 1;

-- Estas tablas se conservan para que puedas seguir iniciando sesión y trabajar:
-- sucursales, usuarios, roles, modulos, roles_modulos,
-- usuarios_modulos, usuarios_sucursales, categorias_articulo.
