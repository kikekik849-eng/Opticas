const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
for (const file of ['public/loggin.html', 'server/server.js', 'server/db.js']) {
  if (!fs.existsSync(path.join(root, file))) {
    throw new Error(`Falta ${file}. Despliega desde la raíz del repositorio, no desde server.`);
  }
}
for (const name of Object.keys(require('../../package.json').dependencies)) {
  require.resolve(name, { paths: [root] });
}
console.log('Estructura y dependencias listas. El frontend es estático y no requiere compilación.');
