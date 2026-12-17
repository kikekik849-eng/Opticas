USE opticas_app;

-- El estado compartido por módulo almacenaba documentos JSON de la antigua
-- capa localStorage simulada. Los módulos ya persisten mediante tablas y APIs.
DROP TABLE IF EXISTS estado_modulo;
