INSERT INTO modulos (codigo,nombre,archivo)
VALUES ('reportes_administrativos','Reportes administrativos','reportes_administrativos.html')
ON DUPLICATE KEY UPDATE nombre=VALUES(nombre),archivo=VALUES(archivo);

INSERT IGNORE INTO roles_modulos (rol_id,modulo_id)
SELECT r.id,m.id FROM roles r JOIN modulos m ON m.archivo='reportes_administrativos.html'
WHERE LOWER(r.nombre) LIKE '%administrador%';

INSERT IGNORE INTO usuarios_modulos (usuario_id,modulo_id)
SELECT u.id,m.id FROM usuarios u JOIN roles r ON r.id=u.rol_id
JOIN modulos m ON m.archivo='reportes_administrativos.html'
WHERE u.activo=1 AND LOWER(r.nombre) LIKE '%administrador%';
