const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');
const { findExistingReferences } = require('../helpers/references');

const router = express.Router();
router.use(requireAuth, requireModule('index.html'));
const TYPES = new Set(['1', '2', '3']);

function parseProduct(body = {}) {
  const tipo = String(body.tipo ?? '');
  const marcaNombre = typeof body.marcaNombre === 'string' ? body.marcaNombre.trim() : '';
  const modeloNombre = typeof body.modeloNombre === 'string' ? body.modeloNombre.trim() : '';
  const lineaArmazon = typeof body.lineaArmazon === 'string' ? body.lineaArmazon.trim() : '';
  const tipoLente = typeof body.tipoLente === 'string' ? body.tipoLente.trim() : '';
  const sucursalId = typeof body.sucursalId === 'string' ? body.sucursalId.trim() : '';
  const precioCompra = Number(body.precioCompra ?? 0);
  const precioVenta = Number(body.precioVenta ?? 0);
  if (!TYPES.has(tipo)) return { error: 'El tipo de producto no es válido.' };
  if (!marcaNombre || marcaNombre.length > 120) return { error: 'La marca es obligatoria y debe tener hasta 120 caracteres.' };
  if (!modeloNombre || modeloNombre.length > 160) return { error: 'El modelo es obligatorio y debe tener hasta 160 caracteres.' };
  if (tipo === '1' && (!lineaArmazon || lineaArmazon.length > 100)) return { error: 'Selecciona una línea válida para el armazón.' };
  if (tipo === '3' && (!tipoLente || tipoLente.length > 100)) return { error: 'Selecciona el tipo de lente de contacto.' };
  if (!sucursalId || sucursalId.length > 32) return { error: 'Selecciona una sucursal válida.' };
  if (![precioCompra, precioVenta].every((value) => Number.isFinite(value) && value >= 0 && value <= 9999999999.99)) {
    return { error: 'Los precios deben ser números válidos iguales o mayores que cero.' };
  }
  return { data: { tipo, categoriaId: tipo, marcaNombre, modeloNombre, lineaArmazon: tipo === '1' ? lineaArmazon : null, tipoLente: tipo === '3' ? tipoLente : null, sucursalId, precioCompra: Number(precioCompra.toFixed(2)), precioVenta: Number(precioVenta.toFixed(2)) } };
}

async function branchForUser(connection, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await connection.execute("SELECT id, nombre FROM sucursales WHERE id = ? AND estatus = 'Activa'", [branchId])
    : await connection.execute(
      `SELECT s.id, s.nombre FROM sucursales s
       JOIN usuarios_sucursales us ON us.sucursal_id = s.id
       WHERE us.usuario_id = ? AND s.id = ? AND s.estatus = 'Activa'`, [user.id, branchId]
    );
  return rows[0] || null;
}

async function findOrCreateBrand(connection, categoryId, name) {
  const [rows] = await connection.execute(
    'SELECT id, nombre FROM marcas WHERE categoria_id = ? AND nombre = ? LIMIT 1 FOR UPDATE',
    [categoryId, name]
  );
  if (rows.length) return rows[0];
  const [result] = await connection.execute('INSERT INTO marcas (categoria_id, nombre) VALUES (?, ?)', [categoryId, name]);
  return { id: result.insertId, nombre: name };
}

async function findOrCreateModel(connection, brandId, name) {
  const [rows] = await connection.execute(
    'SELECT id, codigo, nombre FROM modelos WHERE marca_id = ? AND nombre = ? LIMIT 1 FOR UPDATE',
    [brandId, name]
  );
  if (rows.length) return rows[0];
  const [codes] = await connection.execute('SELECT codigo FROM modelos WHERE marca_id = ? FOR UPDATE', [brandId]);
  const max = codes.reduce((value, row) => {
    const n = Number(row.codigo);
    return Number.isInteger(n) && n > value ? n : value;
  }, 0);
  const code = String(max + 1).padStart(2, '0');
  const [result] = await connection.execute('INSERT INTO modelos (marca_id, codigo, nombre) VALUES (?, ?, ?)', [brandId, code, name]);
  return { id: result.insertId, codigo: code, nombre: name };
}

function skuFor(tipo, brandId, modelCode, articleId) {
  return `${tipo}${String(brandId).padStart(2, '0')}${String(modelCode || '00').padStart(2, '0')}-${articleId}`;
}

function mapProduct(row) {
  return {
    id: String(row.articulo_id), sku: row.sku || '', tipo: String(row.categoria_id),
    tipoLente: row.tipo_lente || '', lineaArmazon: row.linea_armazon || '',
    marcaId: String(row.marca_id), marcaNombre: row.marca_nombre,
    modeloId: row.modelo_codigo || '', modeloNombre: row.modelo_nombre,
    precioCompra: Number(row.precio_compra_sucursal), precioVenta: Number(row.precio_venta_sucursal),
    fechaRegistro: new Date(row.creado_en).toLocaleDateString('es-MX'),
    sucursalId: row.sucursal_id, sucursalNombre: row.sucursal_nombre,
    pausado: !Boolean(row.disponible)
  };
}

const SELECT_PRODUCTS = `SELECT a.id AS articulo_id, a.sku, a.categoria_id,
  a.creado_en, pd.tipo_lente, pd.linea_armazon, m.id AS marca_id,
  m.nombre AS marca_nombre, mo.codigo AS modelo_codigo, mo.nombre AS modelo_nombre,
  asuc.precio_compra AS precio_compra_sucursal, asuc.precio_venta AS precio_venta_sucursal,
  asuc.activo AS disponible, asuc.sucursal_id, s.nombre AS sucursal_nombre
  FROM articulos a
  JOIN productos_detalle pd ON pd.articulo_id = a.id
  JOIN marcas m ON m.id = pd.marca_id
  JOIN modelos mo ON mo.id = pd.modelo_id
  JOIN articulos_sucursales asuc ON asuc.articulo_id = a.id
  JOIN sucursales s ON s.id = asuc.sucursal_id`;

router.get('/', async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const branch = await branchForUser(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const [[products], [brands], [models]] = await Promise.all([
      pool.execute(`${SELECT_PRODUCTS} WHERE a.tipo = 'PRODUCTO' AND a.activo = 1 AND asuc.sucursal_id = ? ORDER BY a.nombre, a.id`, [branchId]),
      pool.execute('SELECT id, categoria_id, nombre FROM marcas WHERE activa = 1 ORDER BY categoria_id, nombre'),
      pool.execute('SELECT id, marca_id, codigo, nombre FROM modelos WHERE activo = 1 ORDER BY marca_id, nombre')
    ]);
    const database = { '1': [], '2': [], '3': [] };
    for (const brand of brands) database[String(brand.categoria_id)].push({ id: String(brand.id), nombre: brand.nombre });
    const modelosMap = {};
    for (const model of models) {
      const brand = brands.find((item) => Number(item.id) === Number(model.marca_id));
      if (!brand) continue;
      const key = `${brand.categoria_id}_${model.marca_id}`;
      modelosMap[key] ||= [];
      modelosMap[key].push({ subNum: model.codigo || '01', nombre: model.nombre });
    }
    res.json({ ok: true, sucursal: branch, productos: products.map(mapProduct), marcas: database, modelos: modelosMap });
  } catch (error) { next(error); }
});

router.post('/', async (req, res, next) => {
  const { data, error } = parseProduct(req.body);
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, data.sucursalId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const brand = await findOrCreateBrand(connection, data.categoriaId, data.marcaNombre);
    const model = await findOrCreateModel(connection, brand.id, data.modeloNombre);
    const [matching] = await connection.execute(
      `SELECT a.id, a.sku FROM articulos a
       JOIN productos_detalle pd ON pd.articulo_id = a.id
       WHERE a.tipo = 'PRODUCTO' AND pd.marca_id = ? AND pd.modelo_id = ?
         AND pd.linea_armazon <=> ? AND pd.tipo_lente <=> ?
       LIMIT 1 FOR UPDATE`,
      [brand.id, model.id, data.lineaArmazon, data.tipoLente]
    );
    let articleId;
    let sku;
    if (matching.length) {
      articleId = matching[0].id;
      sku = matching[0].sku;
      const [assigned] = await connection.execute('SELECT 1 FROM articulos_sucursales WHERE articulo_id = ? AND sucursal_id = ? LIMIT 1', [articleId, data.sucursalId]);
      if (assigned.length) { await connection.rollback(); return res.status(409).json({ error: 'El producto ya está registrado en esta sucursal.' }); }
    } else {
      const [article] = await connection.execute(
        `INSERT INTO articulos (tipo, categoria_id, nombre, controla_existencia, precio_compra, precio_venta)
         VALUES ('PRODUCTO', ?, ?, 1, 0.00, 0.00)`, [data.categoriaId, data.modeloNombre]
      );
      articleId = article.insertId;
      sku = skuFor(data.tipo, brand.id, model.codigo, articleId);
      await connection.execute('UPDATE articulos SET sku = ? WHERE id = ?', [sku, articleId]);
      await connection.execute(
        'INSERT INTO productos_detalle (articulo_id, marca_id, modelo_id, tipo_lente, linea_armazon) VALUES (?, ?, ?, ?, ?)',
        [articleId, brand.id, model.id, data.tipoLente, data.lineaArmazon]
      );
    }
    await connection.execute(
      'INSERT INTO articulos_sucursales (articulo_id, sucursal_id, precio_compra, precio_venta, activo) VALUES (?, ?, ?, ?, 1)',
      [articleId, data.sucursalId, data.precioCompra, data.precioVenta]
    );
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [data.sucursalId, req.authUser.id, 'Producto creado', `Registró ${data.marcaNombre} ${data.modeloNombre} (${sku}) en ${branch.nombre}.`]
    );
    await connection.commit();
    res.status(201).json({ ok: true, producto: { id: String(articleId), sku, ...data, marcaId: String(brand.id), modeloId: model.codigo, sucursalNombre: branch.nombre, pausado: false } });
  } catch (err) {
    await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'La marca, modelo o código del producto ya existe.' });
    next(err);
  } finally { connection.release(); }
});

router.put('/:id', async (req, res, next) => {
  const articleId = Number(req.params.id);
  const { data, error } = parseProduct(req.body);
  if (!Number.isSafeInteger(articleId) || articleId <= 0) return res.status(400).json({ error: 'El identificador del producto no es válido.' });
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, data.sucursalId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [existing] = await connection.execute(
      `SELECT a.id, a.sku, a.categoria_id, pd.marca_id, pd.modelo_id,
              pd.tipo_lente, pd.linea_armazon
       FROM articulos a JOIN productos_detalle pd ON pd.articulo_id = a.id
       JOIN articulos_sucursales asuc ON asuc.articulo_id = a.id
       WHERE a.id = ? AND a.tipo = 'PRODUCTO' AND asuc.sucursal_id = ? FOR UPDATE`, [articleId, data.sucursalId]
    );
    if (!existing.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el producto en esa sucursal.' }); }
    const brand = await findOrCreateBrand(connection, data.categoriaId, data.marcaNombre);
    const model = await findOrCreateModel(connection, brand.id, data.modeloNombre);
    const [duplicate] = await connection.execute(
      `SELECT a.id FROM articulos a JOIN productos_detalle pd ON pd.articulo_id = a.id
       JOIN articulos_sucursales asuc ON asuc.articulo_id = a.id
       WHERE a.id <> ? AND a.tipo = 'PRODUCTO' AND asuc.sucursal_id = ?
         AND pd.marca_id = ? AND pd.modelo_id = ? AND pd.linea_armazon <=> ? AND pd.tipo_lente <=> ? LIMIT 1`,
      [articleId, data.sucursalId, brand.id, model.id, data.lineaArmazon, data.tipoLente]
    );
    if (duplicate.length) { await connection.rollback(); return res.status(409).json({ error: 'El producto ya existe con esa misma marca, modelo y variante.' }); }
    const current = existing[0];
    const identityChanged = Number(current.categoria_id) !== Number(data.categoriaId)
      || Number(current.marca_id) !== Number(brand.id)
      || Number(current.modelo_id) !== Number(model.id)
      || (current.tipo_lente || null) !== data.tipoLente
      || (current.linea_armazon || null) !== data.lineaArmazon;
    let resultingId = articleId;
    let sku = current.sku;

    if (identityChanged) {
      const [otherBranches] = await connection.execute(
        'SELECT 1 FROM articulos_sucursales WHERE articulo_id = ? AND sucursal_id <> ? LIMIT 1 FOR UPDATE',
        [articleId, data.sucursalId]
      );
      const reference = await findExistingReferences(connection, 'articulos', articleId, ['productos_detalle', 'articulos_sucursales']);
      if (otherBranches.length || reference) {
        // A shared or historically referenced item keeps its original identity.
        // Create a new catalog item for this branch so sales and other branches
        // continue pointing to the original product definition.
        const [article] = await connection.execute(
          `INSERT INTO articulos (tipo, categoria_id, nombre, controla_existencia, precio_compra, precio_venta)
           VALUES ('PRODUCTO', ?, ?, 1, 0.00, 0.00)`, [data.categoriaId, data.modeloNombre]
        );
        resultingId = article.insertId;
        sku = skuFor(data.tipo, brand.id, model.codigo, resultingId);
        await connection.execute('UPDATE articulos SET sku = ? WHERE id = ?', [sku, resultingId]);
        await connection.execute(
          'INSERT INTO productos_detalle (articulo_id, marca_id, modelo_id, tipo_lente, linea_armazon) VALUES (?, ?, ?, ?, ?)',
          [resultingId, brand.id, model.id, data.tipoLente, data.lineaArmazon]
        );
        await connection.execute(
          'INSERT INTO articulos_sucursales (articulo_id, sucursal_id, precio_compra, precio_venta, activo) VALUES (?, ?, ?, ?, 1)',
          [resultingId, data.sucursalId, data.precioCompra, data.precioVenta]
        );
        if (reference) {
          await connection.execute('UPDATE articulos_sucursales SET activo = 0 WHERE articulo_id = ? AND sucursal_id = ?', [articleId, data.sucursalId]);
        } else {
          await connection.execute('DELETE FROM articulos_sucursales WHERE articulo_id = ? AND sucursal_id = ?', [articleId, data.sucursalId]);
        }
      } else {
        sku = skuFor(data.tipo, brand.id, model.codigo, articleId);
        await connection.execute('UPDATE articulos SET categoria_id = ?, nombre = ?, sku = ? WHERE id = ?', [data.categoriaId, data.modeloNombre, sku, articleId]);
        await connection.execute(
          'UPDATE productos_detalle SET marca_id = ?, modelo_id = ?, tipo_lente = ?, linea_armazon = ? WHERE articulo_id = ?',
          [brand.id, model.id, data.tipoLente, data.lineaArmazon, articleId]
        );
        await connection.execute('UPDATE articulos_sucursales SET precio_compra = ?, precio_venta = ? WHERE articulo_id = ? AND sucursal_id = ?', [data.precioCompra, data.precioVenta, articleId, data.sucursalId]);
      }
    } else {
      await connection.execute('UPDATE articulos_sucursales SET precio_compra = ?, precio_venta = ? WHERE articulo_id = ? AND sucursal_id = ?', [data.precioCompra, data.precioVenta, articleId, data.sucursalId]);
    }
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [data.sucursalId, req.authUser.id, 'Producto actualizado', `Actualizó ${data.marcaNombre} ${data.modeloNombre} (${sku}) en ${branch.nombre}.`]
    );
    await connection.commit();
    res.json({ ok: true, producto: { id: String(resultingId), sku, ...data, marcaId: String(brand.id), modeloId: model.codigo, sucursalNombre: branch.nombre } });
  } catch (err) {
    await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'La marca, modelo o código del producto ya existe.' });
    next(err);
  } finally { connection.release(); }
});

router.patch('/:id/status', async (req, res, next) => {
  const articleId = Number(req.params.id);
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  if (!Number.isSafeInteger(articleId) || articleId <= 0 || typeof req.body?.activo !== 'boolean') return res.status(400).json({ error: 'El identificador o estado del producto no es válido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [result] = await connection.execute('UPDATE articulos_sucursales SET activo = ? WHERE articulo_id = ? AND sucursal_id = ?', [req.body.activo ? 1 : 0, articleId, branchId]);
    if (!result.affectedRows) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el producto en esa sucursal.' }); }
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [branchId, req.authUser.id, req.body.activo ? 'Producto reactivado' : 'Producto pausado', `Cambió la disponibilidad del producto ${articleId} en ${branch.nombre}.`]
    );
    await connection.commit();
    res.json({ ok: true, id: String(articleId), pausado: !req.body.activo });
  } catch (error) {
    await connection.rollback();
    next(error);
  } finally { connection.release(); }
});

router.delete('/:id', async (req, res, next) => {
  const articleId = Number(req.params.id);
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  if (!Number.isSafeInteger(articleId) || articleId <= 0) return res.status(400).json({ error: 'El identificador del producto no es válido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [found] = await connection.execute(
      `SELECT a.id, a.sku, a.nombre FROM articulos a
       JOIN productos_detalle pd ON pd.articulo_id = a.id
       JOIN articulos_sucursales asuc ON asuc.articulo_id = a.id
       WHERE a.id = ? AND a.tipo = 'PRODUCTO' AND asuc.sucursal_id = ? FOR UPDATE`, [articleId, branchId]
    );
    if (!found.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el producto en esa sucursal.' }); }
    const reference = await findExistingReferences(connection, 'articulos', articleId, ['productos_detalle', 'articulos_sucursales']);
    if (reference) {
      await connection.execute('UPDATE articulos_sucursales SET activo = 0 WHERE articulo_id = ? AND sucursal_id = ?', [articleId, branchId]);
      await connection.commit();
      return res.json({ ok: true, id: String(articleId), deleted: false, deactivated: true, reason: 'El producto tiene registros relacionados y se conservó para el historial.' });
    }
    await connection.execute('DELETE FROM articulos_sucursales WHERE articulo_id = ? AND sucursal_id = ?', [articleId, branchId]);
    const [otherBranches] = await connection.execute('SELECT 1 FROM articulos_sucursales WHERE articulo_id = ? LIMIT 1', [articleId]);
    let deleted = false;
    if (!otherBranches.length) {
      await connection.execute('DELETE FROM productos_detalle WHERE articulo_id = ?', [articleId]);
      await connection.execute('DELETE FROM articulos WHERE id = ?', [articleId]);
      deleted = true;
    }
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [branchId, req.authUser.id, 'Producto eliminado', `Eliminó ${found[0].nombre} (${found[0].sku || articleId}) de ${branch.nombre}.`]
    );
    await connection.commit();
    res.json({ ok: true, id: String(articleId), deleted, deactivated: false });
  } catch (error) {
    await connection.rollback();
    next(error);
  } finally { connection.release(); }
});

module.exports = router;
