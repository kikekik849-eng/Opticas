USE opticas_app;

ALTER TABLE etiquetas_guardadas
  ADD COLUMN categoria_id VARCHAR(20) NOT NULL DEFAULT '1' AFTER codigo,
  ADD COLUMN marca_id BIGINT UNSIGNED NULL AFTER categoria_id,
  ADD COLUMN modelo_id BIGINT UNSIGNED NULL AFTER marca_id,
  ADD COLUMN marca_snapshot VARCHAR(120) NOT NULL DEFAULT '' AFTER modelo_id,
  ADD COLUMN modelo_snapshot VARCHAR(160) NOT NULL DEFAULT '' AFTER marca_snapshot,
  ADD COLUMN lote VARCHAR(100) NOT NULL DEFAULT '' AFTER modelo_snapshot,
  ADD COLUMN fecha_lote DATE NULL AFTER lote,
  ADD COLUMN sku_snapshot VARCHAR(180) NOT NULL DEFAULT '' AFTER lote,
  ADD COLUMN cantidad INT UNSIGNED NOT NULL DEFAULT 1 AFTER sku_snapshot,
  ADD COLUMN es_ajuste TINYINT(1) NOT NULL DEFAULT 0 AFTER cantidad,
  ADD COLUMN oculto TINYINT(1) NOT NULL DEFAULT 0 AFTER es_ajuste,
  ADD KEY ix_etiquetas_sucursal_fecha (sucursal_id, fecha),
  ADD KEY ix_etiquetas_marca_modelo (marca_id, modelo_id),
  ADD CONSTRAINT fk_etiquetas_marca FOREIGN KEY (marca_id) REFERENCES marcas(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_etiquetas_modelo FOREIGN KEY (modelo_id) REFERENCES modelos(id) ON DELETE SET NULL;

UPDATE etiquetas_guardadas
SET categoria_id = COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.tipo')),'null'),'1'),
    marca_snapshot = COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.marca')),'null'),''),
    modelo_snapshot = COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.modelo')),'null'),''),
    lote = COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.lote')),'null'),''),
    fecha_lote = STR_TO_DATE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.fechaISO')),'null'),'%Y-%m-%d'),
    sku_snapshot = COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.sku')),'null'),''),
    cantidad = GREATEST(1,COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.cant')) AS UNSIGNED),1)),
    es_ajuste = COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.esAjuste')) AS UNSIGNED),0),
    oculto = COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.oculto')) AS UNSIGNED),0),
    codigo = COALESCE(codigo,NULLIF(JSON_UNQUOTE(JSON_EXTRACT(datos_json,'$.barcodeSKU')),'null'));

UPDATE etiquetas_guardadas e
JOIN marcas m ON m.categoria_id=e.categoria_id AND LOWER(m.nombre)=LOWER(e.marca_snapshot)
SET e.marca_id=m.id;

UPDATE etiquetas_guardadas e
JOIN modelos mo ON mo.marca_id=e.marca_id AND LOWER(mo.nombre)=LOWER(e.modelo_snapshot)
SET e.modelo_id=mo.id;

UPDATE etiquetas_guardadas e
LEFT JOIN categorias_articulo c ON c.id=e.categoria_id
SET e.categoria_id=COALESCE(c.id,'1');

ALTER TABLE etiquetas_guardadas
  ADD CONSTRAINT fk_etiquetas_categoria FOREIGN KEY (categoria_id) REFERENCES categorias_articulo(id) ON DELETE RESTRICT,
  DROP COLUMN datos_json;
