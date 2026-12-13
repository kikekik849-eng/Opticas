USE opticas_app;

ALTER TABLE rutas
  ADD COLUMN despachada_por BIGINT UNSIGNED NULL AFTER despachada_en,
  ADD COLUMN recibida_por BIGINT UNSIGNED NULL AFTER recibida_en,
  ADD KEY ix_rutas_origen_estatus (origen_id, estatus, creada_en),
  ADD KEY ix_rutas_destino_estatus (destino_id, estatus, creada_en),
  ADD CONSTRAINT fk_rutas_despachada_por FOREIGN KEY (despachada_por) REFERENCES usuarios(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_rutas_recibida_por FOREIGN KEY (recibida_por) REFERENCES usuarios(id) ON DELETE SET NULL;

ALTER TABLE ruta_detalles
  ADD COLUMN tipo_item VARCHAR(40) NOT NULL DEFAULT 'Manual' AFTER folio_referencia,
  ADD COLUMN sucursal_referencia_id VARCHAR(32) NULL AFTER tipo_item,
  ADD CONSTRAINT fk_ruta_detalles_sucursal_referencia FOREIGN KEY (sucursal_referencia_id) REFERENCES sucursales(id) ON DELETE SET NULL;

CREATE TABLE ruta_eventos (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  ruta_id BIGINT UNSIGNED NOT NULL,
  usuario_id BIGINT UNSIGNED NULL,
  estatus_anterior ENUM('BORRADOR','EN_RUTA','RECIBIDA','CANCELADA') NULL,
  estatus_nuevo ENUM('BORRADOR','EN_RUTA','RECIBIDA','CANCELADA') NOT NULL,
  titulo VARCHAR(180) NOT NULL,
  detalle TEXT NULL,
  fecha DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ix_ruta_eventos_fecha (ruta_id, fecha, id),
  CONSTRAINT fk_ruta_eventos_ruta FOREIGN KEY (ruta_id) REFERENCES rutas(id) ON DELETE CASCADE,
  CONSTRAINT fk_ruta_eventos_usuario FOREIGN KEY (usuario_id) REFERENCES usuarios(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
