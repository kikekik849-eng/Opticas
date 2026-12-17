const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireModule('reportes_administrativos.html'));

router.get('/sales', async (req, res, next) => {
  const from = typeof req.query.desde === 'string' ? req.query.desde : '';
  const to = typeof req.query.hasta === 'string' ? req.query.hasta : '';
  const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
  const order = req.query.orden === 'menor' ? 'ASC' : 'DESC';
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) || (from && to && from > to)) {
    return res.status(400).json({ error: 'El rango de fechas no es válido.' });
  }
  try {
    let branches;
    if (req.authUser.acceso_global_sucursales) {
      [branches] = await pool.execute("SELECT id,nombre FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre");
    } else {
      [branches] = await pool.execute(`SELECT s.id,s.nombre FROM sucursales s
        JOIN usuarios_sucursales us ON us.sucursal_id=s.id
        WHERE us.usuario_id=? AND s.estatus='Activa' ORDER BY s.es_matriz DESC,s.nombre`, [req.authUser.id]);
    }
    const visibleIds = branches.map(branch => String(branch.id));
    if (branchId && !visibleIds.includes(branchId)) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const allowedIds = branchId ? [branchId] : visibleIds;
    if (!allowedIds.length) return res.json({ ok: true, sucursales: branches, resumen: [], productos: [] });

    const conditions = ["v.estado <> 'CANCELADA'", `v.sucursal_id IN (${allowedIds.map(() => '?').join(',')})`];
    const params = [...allowedIds];
    if (from) { conditions.push('v.fecha >= ?'); params.push(`${from} 00:00:00`); }
    if (to) { conditions.push('v.fecha < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(to); }
    const [rows] = await pool.execute(`SELECT vd.tipo_articulo,vd.descripcion_snapshot,vd.cantidad,vd.total_linea,
        COALESCE(rx.tipo_armazon,'') tipo_armazon
      FROM venta_detalles vd JOIN ventas v ON v.id=vd.venta_id
      LEFT JOIN venta_detalle_recetas rx ON rx.venta_detalle_id=vd.id
      WHERE ${conditions.join(' AND ')}`, params);

    const categories = new Map();
    const products = new Map();
    for (const row of rows) {
      const type = String(row.tipo_articulo || '').toUpperCase();
      const name = String(row.descripcion_snapshot || 'Artículo sin nombre');
      let category;
      if (type === 'MICA') category = 'Micas';
      else if (type === 'MEDICAMENTO') category = 'Medicamentos';
      else if (type === 'SERVICIO' && /consulta/i.test(name)) category = 'Consultas';
      else if (type === 'SERVICIO') category = 'Servicios';
      else if (type === 'PRODUCTO' && (row.tipo_armazon || /armaz[oó]n/i.test(name))) category = 'Armazones';
      else category = 'Artículos';
      const units = Number(row.cantidad) || 0;
      const amount = Number(row.total_linea) || 0;
      const summary = categories.get(category) || { categoria: category, partidas: 0, unidades: 0, importe: 0 };
      summary.partidas += 1; summary.unidades += units; summary.importe += amount; categories.set(category, summary);
      const key = `${category}\0${name}`;
      const product = products.get(key) || { categoria: category, producto: name, unidades: 0, importe: 0 };
      product.unidades += units; product.importe += amount; products.set(key, product);
    }
    const factor = order === 'DESC' ? -1 : 1;
    const sortedProducts = [...products.values()].sort((a,b) => factor * (a.unidades-b.unidades || a.importe-b.importe));
    res.json({ ok: true, sucursales: branches,
      resumen: [...categories.values()].map(item => ({ ...item, importe: Number(item.importe.toFixed(2)) })),
      productos: sortedProducts.map(item => ({ ...item, importe: Number(item.importe.toFixed(2)) })) });
  } catch (error) { next(error); }
});

router.get('/cash-control', async (req, res, next) => {
  const from = typeof req.query.desde === 'string' ? req.query.desde : '';
  const to = typeof req.query.hasta === 'string' ? req.query.hasta : '';
  const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) || (from && to && from > to))
    return res.status(400).json({ error: 'El rango de fechas no es válido.' });
  try {
    let branches;
    if (req.authUser.acceso_global_sucursales) {
      [branches] = await pool.execute("SELECT id,nombre FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre");
    } else {
      [branches] = await pool.execute(`SELECT s.id,s.nombre FROM sucursales s
        JOIN usuarios_sucursales us ON us.sucursal_id=s.id
        WHERE us.usuario_id=? AND s.estatus='Activa' ORDER BY s.es_matriz DESC,s.nombre`, [req.authUser.id]);
    }
    const visibleIds = branches.map(branch => String(branch.id));
    if (branchId && !visibleIds.includes(branchId)) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const allowedIds = branchId ? [branchId] : visibleIds;
    if (!allowedIds.length) return res.json({ ok: true, sucursales: branches, resumen: [], total: { cortes: 0, cortesCerrados: 0, cortesAbiertos: 0, ventas: 0, gastos: 0, retiros: 0, efectivoEsperado: 0, efectivoContado: 0, diferencia: 0 } });

    const dateExpr = "CASE WHEN cc.observaciones LIKE 'CIERRE_SISTEMA:%' THEN STR_TO_DATE(SUBSTRING(cc.observaciones,16,10),'%Y-%m-%d') ELSE DATE(cc.inicio) END";
    const dateConditions = [];
    const dateParams = [];
    if (from) { dateConditions.push(`${dateExpr}>=?`); dateParams.push(from); }
    if (to) { dateConditions.push(`${dateExpr}<=?`); dateParams.push(to); }
    const [closures] = await pool.execute(`SELECT cc.id,c.sucursal_id,DATE_FORMAT(${dateExpr},'%Y-%m-%d') fecha,cc.estado,
        cc.efectivo_esperado,cc.efectivo_contado,cc.diferencia,
        COALESCE(mov.efectivo,0) efectivo,COALESCE(mov.tarjeta,0) tarjeta,COALESCE(mov.transferencia,0) transferencia
      FROM caja_cierres cc JOIN cajas c ON c.id=cc.caja_id
      LEFT JOIN (SELECT cm.cierre_id,
        SUM(CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND COALESCE(v.estado,'')<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' THEN cm.monto ELSE 0 END) efectivo,
        SUM(CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND COALESCE(v.estado,'')<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%tarjeta%' THEN cm.monto ELSE 0 END) tarjeta,
        SUM(CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND COALESCE(v.estado,'')<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%transfer%' THEN cm.monto ELSE 0 END) transferencia
        FROM caja_movimientos cm LEFT JOIN ventas v ON cm.referencia_tipo='VENTA' AND cm.referencia_id=v.id GROUP BY cm.cierre_id) mov ON mov.cierre_id=cc.id
      WHERE c.sucursal_id IN (${allowedIds.map(() => '?').join(',')}) ${dateConditions.length ? `AND ${dateConditions.join(' AND ')}` : ''}
      ORDER BY fecha DESC`, [...allowedIds, ...dateParams]);

    const hasExpenseStateRows = await pool.execute(`SELECT COUNT(*) AS total FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='gastos' AND COLUMN_NAME='estado'`);
    const hasExpenseState = Number(hasExpenseStateRows[0][0].total) > 0;
    const dayCondition = (column) => [from ? `${column}>=?` : '', to ? `${column}<DATE_ADD(?,INTERVAL 1 DAY)` : ''].filter(Boolean);
    const expenseConditions = [`g.sucursal_id IN (${allowedIds.map(() => '?').join(',')})`, ...(hasExpenseState ? ["g.estado='ACTIVO'"] : []), ...dayCondition('g.fecha')];
    const expenseParams = [...allowedIds, ...(from ? [`${from} 00:00:00`] : []), ...(to ? [to] : [])];
    const withdrawalConditions = [`r.sucursal_id IN (${allowedIds.map(() => '?').join(',')})`, ...dayCondition('r.fecha')];
    const withdrawalParams = [...allowedIds, ...(from ? [`${from} 00:00:00`] : []), ...(to ? [to] : [])];
    const [[expenses], [withdrawals]] = await Promise.all([
      pool.execute(`SELECT g.sucursal_id,DATE_FORMAT(g.fecha,'%Y-%m-%d') fecha,COUNT(*) registros,COALESCE(SUM(g.monto),0) monto
        FROM gastos g WHERE ${expenseConditions.join(' AND ')} GROUP BY g.sucursal_id,DATE_FORMAT(g.fecha,'%Y-%m-%d')`, expenseParams),
      pool.execute(`SELECT r.sucursal_id,DATE_FORMAT(r.fecha,'%Y-%m-%d') fecha,COUNT(*) registros,COALESCE(SUM(r.monto),0) monto
        FROM retiros_caja r WHERE ${withdrawalConditions.join(' AND ')} GROUP BY r.sucursal_id,DATE_FORMAT(r.fecha,'%Y-%m-%d')`, withdrawalParams)
    ]);

    const branchNames = new Map(branches.map(branch => [String(branch.id), branch.nombre]));
    const daily = new Map();
    const getDay = (branch, date) => {
      const key = `${branch}|${date}`;
      if (!daily.has(key)) daily.set(key, { sucursalId: branch, sucursal: branchNames.get(branch) || '', fecha: date,
        cortes: 0, cortesCerrados: 0, cortesAbiertos: 0, ventas: 0, gastos: 0, retiros: 0,
        gastosRegistros: 0, retirosRegistros: 0, efectivoEsperado: 0, efectivoContado: 0, diferencia: 0 });
      return daily.get(key);
    };
    for (const row of closures) {
      if (!row.fecha) continue;
      const item = getDay(String(row.sucursal_id), String(row.fecha).slice(0, 10));
      const netSales = Number(row.efectivo || 0) + Number(row.tarjeta || 0) + Number(row.transferencia || 0);
      item.cortes += 1;
      if (row.estado === 'CERRADO') item.cortesCerrados += 1; else item.cortesAbiertos += 1;
      item.ventas += netSales;
      item.efectivoEsperado += Number(row.efectivo_esperado || 0);
      item.efectivoContado += Number(row.efectivo_contado || 0);
      item.diferencia += Number(row.diferencia || 0);
    }
    for (const row of expenses) {
      const item = getDay(String(row.sucursal_id), String(row.fecha).slice(0, 10));
      item.gastos += Number(row.monto || 0); item.gastosRegistros += Number(row.registros || 0);
    }
    for (const row of withdrawals) {
      const item = getDay(String(row.sucursal_id), String(row.fecha).slice(0, 10));
      item.retiros += Number(row.monto || 0); item.retirosRegistros += Number(row.registros || 0);
    }
    const resumen = [...daily.values()].sort((a,b) => b.fecha.localeCompare(a.fecha) || a.sucursal.localeCompare(b.sucursal));
    const round = value => Number(value.toFixed(2));
    for (const row of resumen) for (const key of ['ventas','gastos','retiros','efectivoEsperado','efectivoContado','diferencia']) row[key] = round(row[key]);
    const total = resumen.reduce((sum,row) => {
      for (const key of ['cortes','cortesCerrados','cortesAbiertos','ventas','gastos','retiros','efectivoEsperado','efectivoContado','diferencia']) sum[key] += row[key];
      return sum;
    }, { cortes: 0, cortesCerrados: 0, cortesAbiertos: 0, ventas: 0, gastos: 0, retiros: 0, efectivoEsperado: 0, efectivoContado: 0, diferencia: 0 });
    for (const key of ['ventas','gastos','retiros','efectivoEsperado','efectivoContado','diferencia']) total[key] = round(total[key]);
    res.json({ ok: true, sucursales: branches, total, resumen });
  } catch (error) { next(error); }
});

router.get('/invoices', async (req, res, next) => {
  const from = typeof req.query.desde === 'string' ? req.query.desde : '';
  const to = typeof req.query.hasta === 'string' ? req.query.hasta : '';
  const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
  const search = typeof req.query.buscar === 'string' ? req.query.buscar.trim().slice(0, 100) : '';
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) || (from && to && from > to))
    return res.status(400).json({ error: 'El rango de fechas no es válido.' });
  if (!from && !to && !search) return res.status(400).json({ error: 'Escribe un folio/proveedor o selecciona al menos una fecha para buscar.' });
  try {
    let branches;
    if (req.authUser.acceso_global_sucursales) {
      [branches] = await pool.execute("SELECT id,nombre FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre");
    } else {
      [branches] = await pool.execute(`SELECT s.id,s.nombre FROM sucursales s
        JOIN usuarios_sucursales us ON us.sucursal_id=s.id
        WHERE us.usuario_id=? AND s.estatus='Activa' ORDER BY s.es_matriz DESC,s.nombre`, [req.authUser.id]);
    }
    const visibleIds = branches.map(branch => String(branch.id));
    if (branchId && !visibleIds.includes(branchId)) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const allowedIds = branchId ? [branchId] : visibleIds;
    if (!allowedIds.length) return res.json({ ok: true, sucursales: branches, facturas: [] });

    const conditions = [`c.sucursal_id IN (${allowedIds.map(() => '?').join(',')})`];
    const params = [...allowedIds];
    if (from) { conditions.push('c.fecha>=?'); params.push(from); }
    if (to) { conditions.push('c.fecha<=?'); params.push(to); }
    if (search) { conditions.push('(c.folio_proveedor LIKE ? OR p.nombre LIKE ?)'); params.push(`%${search}%`, `%${search}%`); }
    const [rows] = await pool.execute(`SELECT c.id,c.sucursal_id,c.tipo_entrada,c.folio_proveedor,DATE_FORMAT(c.fecha,'%Y-%m-%d') fecha,c.estado,
        c.subtotal,c.impuestos,c.total,c.observaciones,p.nombre proveedor,s.nombre sucursal_nombre
      FROM compras c JOIN proveedores p ON p.id=c.proveedor_id JOIN sucursales s ON s.id=c.sucursal_id
      WHERE ${conditions.join(' AND ')} ORDER BY c.fecha DESC,c.id DESC`, params);
    const ids = rows.map(row => row.id);
    const itemsByPurchase = new Map();
    if (ids.length) {
      const [items] = await pool.execute(`SELECT cd.compra_id,cd.articulo_id,cd.descripcion_snapshot,cd.cantidad,
          cd.costo_unitario,cd.total_linea,cd.lote,DATE_FORMAT(cd.fecha_caducidad,'%Y-%m-%d') fecha_caducidad,cd.iva_porcentaje,a.sku,
          m.nombre marca,mo.nombre modelo
        FROM compra_detalles cd JOIN articulos a ON a.id=cd.articulo_id
        LEFT JOIN productos_detalle pd ON pd.articulo_id=a.id
        LEFT JOIN marcas m ON m.id=pd.marca_id LEFT JOIN modelos mo ON mo.id=pd.modelo_id
        WHERE cd.compra_id IN (${ids.map(() => '?').join(',')}) ORDER BY cd.id`, ids);
      for (const item of items) {
        const list = itemsByPurchase.get(String(item.compra_id)) || [];
        list.push({ articuloId: String(item.articulo_id), sku: item.sku || '',
          descripcion: item.descripcion_snapshot || '', marca: item.marca || '', modelo: item.modelo || '',
          cantidad: Number(item.cantidad), costo: Number(item.costo_unitario), total: Number(item.total_linea),
          lote: item.lote || '', fechaCaducidad: item.fecha_caducidad ? String(item.fecha_caducidad).slice(0,10) : '',
          iva: Number(item.iva_porcentaje || 0) });
        itemsByPurchase.set(String(item.compra_id), list);
      }
    }
    res.json({ ok: true, sucursales: branches, facturas: rows.map(row => ({
      id: String(row.id), folio: row.folio_proveedor || `COMP-${row.id}`, tipoEntrada: row.tipo_entrada || '',
      fecha: String(row.fecha).slice(0,10), estado: row.estado || '', proveedor: row.proveedor || '',
      subtotal: Number(row.subtotal || 0), impuestos: Number(row.impuestos || 0), total: Number(row.total || 0),
      comentarios: row.observaciones || '', sucursalId: String(row.sucursal_id), sucursalNombre: row.sucursal_nombre,
      items: itemsByPurchase.get(String(row.id)) || []
    })) });
  } catch (error) { next(error); }
});

router.get('/workshop', async (req, res, next) => {
  const from = typeof req.query.desde === 'string' ? req.query.desde : '';
  const to = typeof req.query.hasta === 'string' ? req.query.hasta : '';
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) || (from && to && from > to))
    return res.status(400).json({ error: 'El rango de fechas no es válido.' });
  try {
    let branches;
    if (req.authUser.acceso_global_sucursales) {
      [branches] = await pool.execute("SELECT id,nombre FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre");
    } else {
      [branches] = await pool.execute(`SELECT s.id,s.nombre FROM sucursales s
        JOIN usuarios_sucursales us ON us.sucursal_id=s.id
        WHERE us.usuario_id=? AND s.estatus='Activa' ORDER BY s.es_matriz DESC,s.nombre`, [req.authUser.id]);
    }
    const visibleIds = branches.map(branch => String(branch.id));
    if (!visibleIds.length) return res.json({ ok: true, total: { enviados: 0, productosEnviados: 0, terminados: 0, productosTerminados: 0 }, talleres: [], detalles: [] });
    const branchScopeForRoute = req.authUser.acceso_global_sucursales ? '' :
      ` AND (r.origen_id IN (${visibleIds.map(() => '?').join(',')}) OR r.destino_id IN (${visibleIds.map(() => '?').join(',')}))`;
    const [sentRows] = await pool.execute(`SELECT enviados.sucursal_taller_id,COUNT(*) trabajos,
        COALESCE(SUM(enviados.cantidad),0) productos
      FROM (
        SELECT DISTINCT re.id evento_id,ot.id orden_id,ot.sucursal_taller_id,vd.cantidad
        FROM ruta_eventos re JOIN rutas r ON r.id=re.ruta_id
        JOIN ruta_detalles rd ON rd.ruta_id=r.id
        JOIN ventas v ON v.folio=rd.folio_referencia AND v.sucursal_id=rd.sucursal_referencia_id AND v.estado<>'CANCELADA'
        JOIN venta_detalles vd ON vd.venta_id=v.id
        JOIN ordenes_taller ot ON ot.venta_detalle_id=vd.id
        WHERE re.estatus_nuevo='EN_RUTA' AND r.tipo='Envío RX a Taller Matriz'
          AND (? IS NULL OR re.fecha>=?) AND (? IS NULL OR re.fecha<DATE_ADD(?,INTERVAL 1 DAY))${branchScopeForRoute}
      ) enviados GROUP BY enviados.sucursal_taller_id`,
      [from || null, ...(from ? [`${from} 00:00:00`] : [null]), to || null, ...(to ? [to] : [null]), ...(!req.authUser.acceso_global_sucursales ? [...visibleIds, ...visibleIds] : [])]);

    const completionConditions = [];
    const completionParams = [];
    if (from) { completionConditions.push('terminados.fecha_terminado>=?'); completionParams.push(`${from} 00:00:00`); }
    if (to) { completionConditions.push('terminados.fecha_terminado<DATE_ADD(?,INTERVAL 1 DAY)'); completionParams.push(to); }
    if (!req.authUser.acceso_global_sucursales) {
      completionConditions.push(`(ot.sucursal_origen_id IN (${visibleIds.map(() => '?').join(',')}) OR ot.sucursal_taller_id IN (${visibleIds.map(() => '?').join(',')}))`);
      completionParams.push(...visibleIds, ...visibleIds);
    }
    const [finishedRows] = await pool.execute(`SELECT ot.sucursal_taller_id,COUNT(*) trabajos,COALESCE(SUM(vd.cantidad),0) productos
      FROM (SELECT orden_taller_id,MIN(fecha) fecha_terminado FROM taller_eventos WHERE estado='En Espera' GROUP BY orden_taller_id) terminados
      JOIN ordenes_taller ot ON ot.id=terminados.orden_taller_id
      JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id JOIN ventas v ON v.id=vd.venta_id AND v.estado<>'CANCELADA'
      WHERE ${completionConditions.length ? completionConditions.join(' AND ') : '1=1'}
      GROUP BY ot.sucursal_taller_id`, completionParams);

    const detailConditions = ["v.estado<>'CANCELADA'"];
    const detailParams = [];
    const eventInPeriod = (dateColumn) => {
      const clauses = [`${dateColumn} IS NOT NULL`];
      if (from) { clauses.push(`${dateColumn}>=?`); detailParams.push(`${from} 00:00:00`); }
      if (to) { clauses.push(`${dateColumn}<DATE_ADD(?,INTERVAL 1 DAY)`); detailParams.push(to); }
      return `(${clauses.join(' AND ')})`;
    };
    if (from || to) detailConditions.push(`(${eventInPeriod('envios.fecha_envio')} OR ${eventInPeriod('terminados.fecha_terminado')})`);
    else detailConditions.push('(envios.fecha_envio IS NOT NULL OR terminados.fecha_terminado IS NOT NULL)');
    if (!req.authUser.acceso_global_sucursales) {
      detailConditions.push(`(ot.sucursal_origen_id IN (${visibleIds.map(() => '?').join(',')}) OR ot.sucursal_taller_id IN (${visibleIds.map(() => '?').join(',')}))`);
      detailParams.push(...visibleIds, ...visibleIds);
    }
    const [detailRows] = await pool.execute(`SELECT ot.id orden_id,ot.sucursal_taller_id,taller.nombre taller,
        ot.sucursal_origen_id,sucursal.nombre sucursal_origen,v.folio,v.paciente_nombre,
        vd.sku_snapshot,vd.descripcion_snapshot,vd.cantidad,vd.costo_unitario_snapshot,vd.precio_unitario,vd.total_linea,
        ROUND(vd.cantidad*vd.costo_unitario_snapshot,2) costo_total,
        ROUND(vd.total_linea-(vd.cantidad*vd.costo_unitario_snapshot),2) utilidad_bruta,
        DATE_FORMAT(envios.fecha_envio,'%Y-%m-%d %H:%i:%s') fecha_envio,
        DATE_FORMAT(terminados.fecha_terminado,'%Y-%m-%d %H:%i:%s') fecha_terminado
      FROM ordenes_taller ot
      JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id
      JOIN ventas v ON v.id=vd.venta_id
      JOIN sucursales taller ON taller.id=ot.sucursal_taller_id
      JOIN sucursales sucursal ON sucursal.id=ot.sucursal_origen_id
      LEFT JOIN (SELECT v.id venta_id,MIN(re.fecha) fecha_envio
        FROM ventas v JOIN rutas r ON r.tipo='Envío RX a Taller Matriz'
        JOIN ruta_detalles rd ON rd.ruta_id=r.id AND rd.folio_referencia=v.folio
          AND COALESCE(rd.sucursal_referencia_id,r.origen_id)=v.sucursal_id
        JOIN ruta_eventos re ON re.ruta_id=r.id AND re.estatus_nuevo='EN_RUTA'
        GROUP BY v.id) envios ON envios.venta_id=v.id
      LEFT JOIN (SELECT orden_taller_id,MIN(fecha) fecha_terminado
        FROM taller_eventos WHERE estado='En Espera' GROUP BY orden_taller_id) terminados ON terminados.orden_taller_id=ot.id
      WHERE ${detailConditions.join(' AND ')}
      ORDER BY taller.nombre,v.folio,ot.id`, detailParams);

    const result = new Map(branches.map(branch => [String(branch.id), { sucursalId: String(branch.id), taller: branch.nombre,
      enviados: 0, productosEnviados: 0, terminados: 0, productosTerminados: 0 }]));
    for (const row of sentRows) {
      const item = result.get(String(row.sucursal_taller_id));
      if (item) { item.enviados = Number(row.trabajos); item.productosEnviados = Number(row.productos); }
    }
    for (const row of finishedRows) {
      const item = result.get(String(row.sucursal_taller_id));
      if (item) { item.terminados = Number(row.trabajos); item.productosTerminados = Number(row.productos); }
    }
    const talleres = [...result.values()];
    const detalles = detailRows.map(row => ({ id: String(row.orden_id), tallerId: String(row.sucursal_taller_id),
      taller: row.taller, sucursalOrigenId: String(row.sucursal_origen_id), sucursalOrigen: row.sucursal_origen,
      folio: row.folio, paciente: row.paciente_nombre || 'Público General', sku: row.sku_snapshot || '',
      producto: row.descripcion_snapshot, cantidad: Number(row.cantidad),
      costoUnitario: Number(row.costo_unitario_snapshot), costoTotal: Number(row.costo_total),
      precioVentaUnitario: Number(row.precio_unitario), totalVenta: Number(row.total_linea),
      utilidadBruta: Number(row.utilidad_bruta), fechaEnvio: row.fecha_envio || '', fechaTerminado: row.fecha_terminado || '' }));
    res.json({ ok: true, detalles, total: talleres.reduce((sum,item) => ({ enviados: sum.enviados+item.enviados,
      productosEnviados: sum.productosEnviados+item.productosEnviados, terminados: sum.terminados+item.terminados,
      productosTerminados: sum.productosTerminados+item.productosTerminados }),
      { enviados: 0, productosEnviados: 0, terminados: 0, productosTerminados: 0 }), talleres });
  } catch (error) { next(error); }
});

module.exports = router;
