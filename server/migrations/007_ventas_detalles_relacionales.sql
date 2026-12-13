USE opticas_app;

-- Los datos repetibles de cada partida se guardan en columnas relacionales.
ALTER TABLE venta_detalles
  ADD COLUMN descuento_porcentaje DECIMAL(7,3) NOT NULL DEFAULT 0.000 AFTER descuento_monto,
  ADD COLUMN modalidad_mica VARCHAR(80) NULL AFTER descuento_porcentaje,
  ADD COLUMN tipo_armazon VARCHAR(80) NULL AFTER modalidad_mica,
  ADD COLUMN presentacion_snapshot VARCHAR(120) NULL AFTER tipo_armazon;

UPDATE venta_detalles
SET descuento_porcentaje = COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(datos_adicionales,'$.descuentoPorcentaje')) AS DECIMAL(7,3)),0),
    modalidad_mica = NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_adicionales,'$.modalidadInicial')),'null'),
    tipo_armazon = NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_adicionales,'$.tipoArmazonVenta')),'null'),
    presentacion_snapshot = NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_adicionales,'$.presentacion')),'null')
WHERE datos_adicionales IS NOT NULL;

CREATE TABLE venta_detalle_recetas (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  venta_detalle_id BIGINT UNSIGNED NOT NULL,
  tipo_armazon VARCHAR(80) NULL,
  od_esfera VARCHAR(24) NOT NULL DEFAULT '',
  od_cilindro VARCHAR(24) NOT NULL DEFAULT '',
  od_eje VARCHAR(24) NOT NULL DEFAULT '',
  od_adicion VARCHAR(24) NOT NULL DEFAULT '',
  od_ao VARCHAR(24) NOT NULL DEFAULT '',
  od_di VARCHAR(24) NOT NULL DEFAULT '',
  oi_esfera VARCHAR(24) NOT NULL DEFAULT '',
  oi_cilindro VARCHAR(24) NOT NULL DEFAULT '',
  oi_eje VARCHAR(24) NOT NULL DEFAULT '',
  oi_adicion VARCHAR(24) NOT NULL DEFAULT '',
  oi_ao VARCHAR(24) NOT NULL DEFAULT '',
  oi_di VARCHAR(24) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  UNIQUE KEY uq_venta_detalle_receta (venta_detalle_id),
  CONSTRAINT fk_venta_detalle_recetas_detalle
    FOREIGN KEY (venta_detalle_id) REFERENCES venta_detalles(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO venta_detalle_recetas
  (venta_detalle_id,tipo_armazon,od_esfera,od_cilindro,od_eje,od_adicion,od_ao,od_di,
   oi_esfera,oi_cilindro,oi_eje,oi_adicion,oi_ao,oi_di)
SELECT vd.id,
       COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.tipoArmazon')),'null'),
                NULLIF(JSON_UNQUOTE(JSON_EXTRACT(vd.datos_adicionales,'$.tipoArmazonVenta')),'null')),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.od.esf')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.od.cil')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.od.eje')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.od.add')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.od.ao')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.od.di')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.oi.esf')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.oi.cil')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.oi.eje')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.oi.add')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.oi.ao')),''),
       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vd.graduacion_json,'$.oi.di')),'')
FROM venta_detalles vd
WHERE vd.graduacion_json IS NOT NULL
   OR JSON_EXTRACT(vd.datos_adicionales,'$.tipoArmazonVenta') IS NOT NULL;

-- Datos bancarios de devolución se separan del encabezado de venta y tienen acceso limitado.
CREATE TABLE venta_devoluciones_bancarias (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  venta_id BIGINT UNSIGNED NOT NULL,
  banco VARCHAR(120) NOT NULL,
  numero_cuenta VARCHAR(80) NOT NULL,
  clabe VARCHAR(30) NOT NULL,
  titular VARCHAR(180) NOT NULL,
  capturada_por BIGINT UNSIGNED NULL,
  creada_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actualizada_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_devolucion_bancaria_venta (venta_id),
  KEY ix_devolucion_bancaria_usuario (capturada_por),
  CONSTRAINT fk_devolucion_bancaria_venta FOREIGN KEY (venta_id) REFERENCES ventas(id) ON DELETE CASCADE,
  CONSTRAINT fk_devolucion_bancaria_usuario FOREIGN KEY (capturada_por) REFERENCES usuarios(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
