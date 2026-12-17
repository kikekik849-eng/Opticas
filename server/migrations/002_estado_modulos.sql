USE opticas_app;

CREATE TABLE IF NOT EXISTS estado_modulo (
  clave VARCHAR(100) NOT NULL,
  scope_id VARCHAR(32) NOT NULL DEFAULT '*',
  sucursal_id VARCHAR(32) NULL,
  datos JSON NOT NULL,
  valor_es_json TINYINT(1) NOT NULL DEFAULT 1,
  actualizado_por BIGINT UNSIGNED NULL,
  actualizado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (clave, scope_id),
  UNIQUE KEY uq_estado_modulo_sucursal (clave, sucursal_id),
  CONSTRAINT fk_estado_modulo_sucursal
    FOREIGN KEY (sucursal_id) REFERENCES sucursales(id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_estado_modulo_usuario
    FOREIGN KEY (actualizado_por) REFERENCES usuarios(id)
    ON DELETE SET NULL
);
