# Despliegue en Hostinger

## Ajustes del despliegue

Sube estos cambios a la rama que despliegas (por ejemplo main).
Selecciona la raíz del repositorio (`./`), que contiene public, server y el nuevo package.json.
No selecciones public ni server como raíz.

- Marco: Express.
- Node.js: 22.x.
- Tiempo de ejecución: Node.js.
- Gestor: npm.
- Compilación: npm run build.
- Archivo de entrada: server/server.js.
- Si aparece comando de inicio: npm start.
- Sin directorio de salida de frontend: Express sirve public directamente.

Hostinger instala las dependencias desde package.json y package-lock.json de la raíz.
El build comprueba que public y las dependencias estén presentes; no necesita MySQL ni secretos.
server conserva sus archivos package para seguir usando npm ci y npm start dentro de server en local.
Si se cambia una dependencia en el futuro, mantén sincronizados ambos pares de archivos package.

## Variables del panel

Consulta server/.env.example. Usa NODE_ENV=production, HOST=0.0.0.0 y COOKIE_SECURE=true.
Genera SESSION_SECRET con `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
No fijes PORT salvo indicación de Hostinger. El servidor respeta el puerto asignado por el proveedor.
El .env local no se sube a GitHub. No uses allí la contraseña root de tu computadora.

## MySQL

Crea una base y un usuario desde el panel de Hostinger e importa un respaldo completo actualizado.
Utiliza los nombres completos asignados por el proveedor (pueden llevar prefijos).
DB_HOST debe ser el host indicado por Hostinger; para su MySQL local de Node.js suele ser 127.0.0.1.
Configura DB_PORT, DB_NAME, DB_USER y DB_PASSWORD con esos datos.
El respaldo debe incluir sessions, usuarios, permisos y el resto del esquema relacional.
Las migraciones de este repositorio no sustituyen el respaldo completo ni se ejecutan al arrancar.
Usa una cuenta MySQL propia de la aplicación con permisos sobre su base, no root en producción.

## Mientras no haya base

Se pueden abrir las páginas; el login y las operaciones devuelven 503 indicando que MySQL está pendiente.
No se guardan datos en el navegador ni se habilita una base alternativa.
/api/health responde HTTP 503, servidor=true, baseDisponible=false.
Si el panel admite una comprobación del proceso antes de conectar MySQL, usa /loggin.html.
El sistema completo no puede funcionar sin una MySQL accesible desde el hosting.
Después de configurar/importar MySQL, reinicia o vuelve a implementar la aplicación.

## Verificación

1. En los registros debe aparecer Servidor iniciado y, con MySQL conectado, Almacén de sesiones conectado.
2. /loggin.html debe responder 200 y mostrar su diseño.
3. /api/health debe responder 200 con ok=true, persistenciaRelacional=true y migracionesPendientes=[].
4. Prueba iniciar sesión, recargar, consultar un módulo permitido y cerrar sesión usando HTTPS.
5. Valida altas y consultas en la base con datos de prueba antes del uso real.

No uses --watch en producción. Hostinger administra el proceso y los reinicios.
HTTPS termina en el proxy del proveedor; Express confía en un proxy y utiliza cookies seguras en producción.
Si hay otro proxy adicional, revisa trust proxy antes de usarlo.
