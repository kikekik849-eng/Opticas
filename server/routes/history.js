const express=require('express');
const pool=require('../db');
const {requireAuth,requireModule}=require('../middleware/auth');

const router=express.Router();
const linkedSale=`rd.folio_referencia=v.folio AND COALESCE(rd.sucursal_referencia_id,
  CASE WHEN r.tipo='Retorno Trabajo Terminado' THEN r.destino_id ELSE r.origen_id END)=v.sucursal_id`;
router.use(requireAuth,requireModule('historial.html'));
router.use(async(_req,res,next)=>{
  try{
    const [tables]=await pool.execute(`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME IN ('ruta_eventos','venta_detalle_recetas')`);
    const [columns]=await pool.execute(`SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND ((TABLE_NAME='venta_detalles' AND COLUMN_NAME IN ('descuento_porcentaje','modalidad_mica','presentacion_snapshot','graduacion_json','datos_adicionales'))
        OR (TABLE_NAME='rutas' AND COLUMN_NAME IN ('despachada_por','recibida_por'))
        OR (TABLE_NAME='ruta_detalles' AND COLUMN_NAME IN ('tipo_item','sucursal_referencia_id'))
        OR (TABLE_NAME='ordenes_taller' AND COLUMN_NAME='datos_adicionales'))`);
    const tableNames=new Set(tables.map(row=>row.TABLE_NAME));
    const columnNames=new Set(columns.map(row=>`${row.TABLE_NAME}.${row.COLUMN_NAME}`));
    if(!tableNames.has('venta_detalle_recetas')||!['venta_detalles.descuento_porcentaje','venta_detalles.modalidad_mica','venta_detalles.presentacion_snapshot'].every(name=>columnNames.has(name)))
      return res.status(503).json({error:'Falta aplicar server/migrations/007_ventas_detalles_relacionales.sql.'});
    if(!tableNames.has('ruta_eventos')||!['rutas.despachada_por','rutas.recibida_por','ruta_detalles.tipo_item','ruta_detalles.sucursal_referencia_id'].every(name=>columnNames.has(name)))
      return res.status(503).json({error:'Falta aplicar server/migrations/009_rutas_operativas.sql.'});
    const [legacy]=await pool.execute(`SELECT COUNT(*) total FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND ((TABLE_NAME='venta_detalles' AND COLUMN_NAME IN ('graduacion_json','datos_adicionales'))
        OR (TABLE_NAME='ordenes_taller' AND COLUMN_NAME='datos_adicionales'))`);
    if(Number(legacy[0].total))return res.status(503).json({error:'Falta aplicar server/migrations/011_eliminar_columnas_json.sql para habilitar el historial relacional.'});
    next();
  }catch(error){next(error);}
});

router.get('/branches',async(_req,res,next)=>{
  try{const [rows]=await pool.execute("SELECT id,clave,nombre,estatus,es_matriz FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre");
    res.json({ok:true,sucursales:rows.map(s=>({id:s.id,clave:s.clave,nombre:s.nombre,estatus:s.estatus,esMatriz:Boolean(s.es_matriz)}))});
  }catch(error){next(error);}
});

router.get('/',async(req,res,next)=>{
  try{
    let branchIds=[];
    if(!req.authUser.acceso_global_sucursales){
      const [assignments]=await pool.execute('SELECT sucursal_id FROM usuarios_sucursales WHERE usuario_id=?',[req.authUser.id]);
      branchIds=assignments.map(x=>x.sucursal_id);
    }
    if(!req.authUser.acceso_global_sucursales&&!branchIds.length)return res.json({ok:true,ventas:[],rutas:[],ordenesTaller:[],eventosTaller:[],abonos:[]});
    const marks=branchIds.map(()=>'?').join(',');
    const conditions=[], params=[];
    if(!req.authUser.acceso_global_sucursales){
      conditions.push(`(v.sucursal_id IN (${marks}) OR EXISTS(SELECT 1 FROM ruta_detalles rd JOIN rutas r ON r.id=rd.ruta_id
        WHERE ${linkedSale} AND (r.origen_id IN (${marks}) OR r.destino_id IN (${marks}))))`);
      params.push(...branchIds,...branchIds,...branchIds);
    }
    if(req.query.folio!==undefined){
      if(typeof req.query.folio!=='string'||!req.query.folio.trim()||req.query.folio.trim().length>100)
        return res.status(400).json({error:'El folio de búsqueda no es válido.'});
      conditions.push('v.folio=?');
      params.push(req.query.folio.trim());
    }
    if(req.query.antes!==undefined){
      const cursor=typeof req.query.antes==='string'&&req.query.antes.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|(\d{1,20})$/);
      if(!cursor)return res.status(400).json({error:'La referencia de la página no es válida.'});
      conditions.push('(v.fecha<? OR (v.fecha=? AND v.id<?))');
      params.push(cursor[1],cursor[1],cursor[2]);
    }
    const where=conditions.length?`WHERE ${conditions.join(' AND ')}`:'';
    const [sales]=await pool.execute(`SELECT v.*,s.nombre sucursal_nombre,s.prefijo_nota,
      (SELECT COALESCE(SUM(CASE WHEN p.tipo='PAGO' THEN p.monto ELSE -p.monto END),0) FROM venta_pagos p WHERE p.venta_id=v.id) pagado,
      (SELECT COALESCE(SUM(CASE WHEN p.tipo='PAGO' THEN p.monto ELSE 0 END),0) FROM venta_pagos p WHERE p.venta_id=v.id) pagado_bruto,
      DATE_FORMAT(v.fecha,'%Y-%m-%d') fecha_iso,TIME_FORMAT(v.fecha,'%H:%i') hora_iso,
      DATE_FORMAT(v.fecha,'%Y-%m-%d %H:%i:%s') fecha_cursor
      FROM ventas v JOIN sucursales s ON s.id=v.sucursal_id ${where}
      ORDER BY v.fecha DESC,v.id DESC LIMIT 2001`,params);
    const hasMore=sales.length>2000;
    if(hasMore)sales.pop();
    const lastSale=sales.at(-1);
    const siguiente=hasMore?`${lastSale.fecha_cursor}|${lastSale.id}`:null;
    const saleIds=sales.map(x=>x.id);const saleMarks=saleIds.map(()=>'?').join(',');
    const detailsBySale=new Map(),paymentsBySale=new Map();let detailRows=[],paymentRows=[];
    if(saleIds.length){
      [detailRows]=await pool.execute(`SELECT vd.id,vd.venta_id,vd.articulo_id,vd.tipo_articulo,vd.sku_snapshot,vd.descripcion_snapshot,vd.cantidad,
        vd.precio_unitario,vd.descuento_porcentaje,vd.descuento_monto,vd.total_linea,vd.modalidad_mica,vd.presentacion_snapshot,
        a.tipo tipo_db,a.categoria_id categoria_db,a.sku,m.nombre marca,mo.nombre modelo,md.presentacion,cm.linea mica_linea,rx.tipo_armazon rx_armazon,
        rx.od_esfera,rx.od_cilindro,rx.od_eje,rx.od_adicion,rx.od_ao,rx.od_di,rx.oi_esfera,rx.oi_cilindro,rx.oi_eje,rx.oi_adicion,rx.oi_ao,rx.oi_di
        FROM venta_detalles vd LEFT JOIN articulos a ON a.id=vd.articulo_id LEFT JOIN productos_detalle pd ON pd.articulo_id=a.id
        LEFT JOIN marcas m ON m.id=pd.marca_id LEFT JOIN modelos mo ON mo.id=pd.modelo_id LEFT JOIN medicamentos_detalle md ON md.articulo_id=a.id
        LEFT JOIN catalogo_micas cm ON cm.articulo_id=a.id
        LEFT JOIN venta_detalle_recetas rx ON rx.venta_detalle_id=vd.id WHERE vd.venta_id IN (${saleMarks}) ORDER BY vd.id`,saleIds);
      [paymentRows]=await pool.execute(`SELECT p.venta_id,DATE_FORMAT(p.fecha,'%Y-%m-%d') fecha,TIME_FORMAT(p.fecha,'%H:%i') hora,p.monto,p.metodo_pago,p.nota,p.tipo,u.usuario,s.nombre sucursal_nombre
        FROM venta_pagos p LEFT JOIN caja_movimientos cm ON cm.id=p.movimiento_caja_id LEFT JOIN usuarios u ON u.id=cm.usuario_id
        LEFT JOIN ventas v ON v.id=p.venta_id LEFT JOIN sucursales s ON s.id=v.sucursal_id
        WHERE p.venta_id IN (${saleMarks}) ORDER BY p.fecha,p.id`,saleIds);
      for(const d of detailRows){
        const list=detailsBySale.get(String(d.venta_id))||[];
        const tipo=d.tipo_db||d.tipo_articulo||'';
        let nombre=d.descripcion_snapshot||'';
        if(tipo==='PRODUCTO'&&d.marca&&d.modelo) nombre=`${d.marca} - ${d.modelo}`;
        else if(tipo==='MICA'&&d.mica_linea&&!nombre.toLowerCase().includes(String(d.mica_linea).toLowerCase())) nombre=`${nombre} - ${d.mica_linea}`;
        const admiteGraduacion=tipo==='MICA'||(tipo==='PRODUCTO'&&String(d.categoria_db||'')==='3');
        const tieneGraduacion=[d.od_esfera,d.od_cilindro,d.od_eje,d.od_adicion,d.od_ao,d.od_di,d.oi_esfera,d.oi_cilindro,d.oi_eje,d.oi_adicion,d.oi_ao,d.oi_di].some(value=>value!==null&&value!==undefined&&String(value).trim()!==''&&String(value).trim()!=='-');
        list.push({id:String(d.articulo_id||d.id),ventaDetalleId:String(d.id),articuloId:d.articulo_id?String(d.articulo_id):null,
          tipo,nombre,descripcion:nombre,sku:d.sku||d.sku_snapshot||'',cantidad:Number(d.cantidad),precio:Number(d.precio_unitario),
          descuentoPorcentaje:Number(d.descuento_porcentaje),descuentoMonto:Number(d.descuento_monto),total:Number(d.total_linea),
          presentacion:d.presentacion_snapshot||d.presentacion||'',modalidadInicial:d.modalidad_mica||'linea',
          categoriaId:d.categoria_db==null?'':String(d.categoria_db),tipoArmazonVenta:admiteGraduacion?(d.rx_armazon||null):null,lineaMica:d.mica_linea||'',
          rx:admiteGraduacion&&tieneGraduacion?{tipoArmazon:d.rx_armazon||'',od:{esf:d.od_esfera,cil:d.od_cilindro,eje:d.od_eje,add:d.od_adicion,ao:d.od_ao,di:d.od_di},oi:{esf:d.oi_esfera,cil:d.oi_cilindro,eje:d.oi_eje,add:d.oi_adicion,ao:d.oi_ao,di:d.oi_di}}:null,
          marcaNombre:d.marca||'',modeloNombre:d.modelo||''});
        detailsBySale.set(String(d.venta_id),list);
      }
      for(const p of paymentRows){const list=paymentsBySale.get(String(p.venta_id))||[];list.push({fecha:p.fecha,hora:p.hora,monto:Number(p.monto),metodo:p.metodo_pago,notaAbono:p.nota||'',tipo:p.tipo,usuario:p.usuario||'',sucursalNombre:p.sucursal_nombre||''});paymentsBySale.set(String(p.venta_id),list);}
    }
    const ordersBySale=new Map();let orderIds=[],orders=[];
    if(saleIds.length){[orders]=await pool.execute(`SELECT ot.id,vd.venta_id,ot.venta_detalle_id,ot.sucursal_origen_id,ot.sucursal_taller_id,ot.estado,
      ot.fecha_creacion,ot.fecha_entrega,v.folio,v.paciente_nombre,v.paciente_telefono,v.paciente_direccion,v.estado_taller,v.estado_ruta,v.fecha_entrega venta_fecha_entrega
      FROM ordenes_taller ot JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id JOIN ventas v ON v.id=vd.venta_id WHERE vd.venta_id IN (${saleMarks}) ORDER BY ot.id`,saleIds);
      orderIds=orders.map(x=>x.id);if(orderIds.length){const marks=orderIds.map(()=>'?').join(',');const [events]=await pool.execute(`SELECT te.*,u.usuario FROM taller_eventos te LEFT JOIN usuarios u ON u.id=te.usuario_id WHERE te.orden_taller_id IN (${marks}) ORDER BY te.fecha,te.id`,orderIds);const eventMap=new Map();for(const ev of events){const list=eventMap.get(String(ev.orden_taller_id))||[];list.push({fechaHora:ev.fecha,fecha:ev.fecha,titulo:ev.titulo,descripcion:ev.titulo,quien:ev.usuario||'',usuario:ev.usuario||'',extra:ev.detalle||'',detalle:ev.detalle||''});eventMap.set(String(ev.orden_taller_id),list);}for(const o of orders){const list=ordersBySale.get(String(o.venta_id))||[];const line=detailsBySale.get(String(o.venta_id))||[];const item=line.find(d=>String(d.ventaDetalleId)===String(o.venta_detalle_id));list.push({id:String(o.id),ventaDetalleId:String(o.venta_detalle_id),nota:o.folio,folio:o.folio,sucursalId:String(o.sucursal_origen_id),sucursalNombre:'',cliente:o.paciente_nombre||'',telefono:o.paciente_telefono||'',direccion:o.paciente_direccion||'',items:line,estadoTaller:o.estado,estado:o.estado,tallerTerminado:/terminad|listo|espera|entregado/i.test(o.estado||''),fechaEntrega:o.fecha_entrega||o.venta_fecha_entrega||'',fechaHoraEntregaSucursal:o.fecha_entrega||'',rx:item?.rx||null,historialEventos:eventMap.get(String(o.id))||[]});ordersBySale.set(String(o.venta_id),list);}}
    }
    let routes=[];
    if(saleIds.length){
      const branchScope=req.authUser.acceso_global_sucursales?'':`AND (r.origen_id IN (${marks}) OR r.destino_id IN (${marks}))`;
      [routes]=await pool.execute(`SELECT r.*,o.nombre origen_nombre,d.nombre destino_nombre,uc.usuario creado_por_usuario,ud.usuario despachado_por_usuario,ur.usuario recibido_por_usuario,
      DATE_FORMAT(r.creada_en,'%d/%m/%Y %H:%i') fecha_creacion,DATE_FORMAT(r.creada_en,'%Y-%m-%dT%H:%i:%s') fecha_creacion_iso
      FROM rutas r JOIN sucursales o ON o.id=r.origen_id JOIN sucursales d ON d.id=r.destino_id LEFT JOIN usuarios uc ON uc.id=r.creada_por
      LEFT JOIN usuarios ud ON ud.id=r.despachada_por LEFT JOIN usuarios ur ON ur.id=r.recibida_por
      WHERE EXISTS (SELECT 1 FROM ruta_detalles rd JOIN ventas v ON ${linkedSale}
        WHERE rd.ruta_id=r.id AND v.id IN (${saleMarks})) ${branchScope}
      ORDER BY r.creada_en DESC,r.id DESC`,[...saleIds,...branchIds,...branchIds]);
    }
    const routeIds=routes.map(r=>r.id),routeItems=new Map(),routeEvents=new Map();
    if(routeIds.length){const q=routeIds.map(()=>'?').join(',');const [items]=await pool.execute(`SELECT rd.*,a.sku,a.nombre articulo_nombre FROM ruta_detalles rd LEFT JOIN articulos a ON a.id=rd.articulo_id WHERE rd.ruta_id IN (${q}) ORDER BY rd.id`,routeIds);for(const x of items){const list=routeItems.get(String(x.ruta_id))||[];list.push({id:String(x.id),codigo:x.folio_referencia||x.sku||'',folio:x.folio_referencia||'',nota:x.folio_referencia||'',articuloId:x.articulo_id?String(x.articulo_id):null,lote:x.lote||'',sucursalId:x.sucursal_referencia_id||'',descripcion:x.descripcion_snapshot||x.articulo_nombre||'',cantidad:Number(x.cantidad),tipo:x.tipo_item||'Manual'});routeItems.set(String(x.ruta_id),list);}const [evs]=await pool.execute(`SELECT re.*,u.usuario FROM ruta_eventos re LEFT JOIN usuarios u ON u.id=re.usuario_id WHERE re.ruta_id IN (${q}) ORDER BY re.fecha,re.id`,routeIds);for(const e of evs){const list=routeEvents.get(String(e.ruta_id))||[];list.push({fechaHora:e.fecha,fecha:e.fecha,titulo:e.titulo,quien:e.usuario||'',usuario:e.usuario||'',detalle:e.detalle||'',sucursal:''});routeEvents.set(String(e.ruta_id),list);}}
    const routeState={BORRADOR:'Preparando',EN_RUTA:'En Ruta',RECIBIDA:'Recibido',CANCELADA:'Cancelada'};
    const mappedRoutes=routes.map(r=>({id:String(r.id),folio:r.folio,tipo:r.tipo,origenId:r.origen_id,origenNombre:r.origen_nombre,destinoId:r.destino_id,destinoNombre:r.destino_nombre,mensajero:r.mensajero||'',prioridad:r.prioridad||'',estatus:routeState[r.estatus]||r.estatus,notas:r.notas||'',moverInventario:Boolean(r.mover_inventario),fechaCreacion:r.fecha_creacion,fechaCreacionISO:r.fecha_creacion_iso,creadoPor:r.creado_por_usuario||'',fechaDespacho:r.despachada_en||null,despachadoPor:r.despachado_por_usuario||'',fechaRecepcion:r.recibida_en||null,fechaRecepcionMatriz:r.tipo==='Envío RX a Taller Matriz'?r.recibida_en:null,recibidoMatrizPor:r.tipo==='Envío RX a Taller Matriz'?(r.recibido_por_usuario||''):'',fechaRecepcionSucursal:r.tipo==='Retorno Trabajo Terminado'?r.recibida_en:null,recibidoSucursalPor:r.tipo==='Retorno Trabajo Terminado'?(r.recibido_por_usuario||''):'',recibidoPor:r.recibido_por_usuario||'',items:routeItems.get(String(r.id))||[],folios:(routeItems.get(String(r.id))||[]).map(i=>i.codigo),historialEventos:routeEvents.get(String(r.id))||[]}));
    const mappedSales=sales.map(v=>{const paid=Number(v.pagado)||0;const payment=paymentsBySale.get(String(v.id))||[];const saleItems=detailsBySale.get(String(v.id))||[];const globalDiscountPercent=Number(v.descuento_porcentaje)||0;const subtotalAfterItemDiscounts=saleItems.reduce((sum,item)=>sum+(Number(item.total)||0),0);const requiresWorkshop=saleItems.some(item=>item.tipo==='MICA'||(item.tipo==='PRODUCTO'&&String(item.categoriaId||'')==='3'&&Boolean(item.rx)));return{id:String(v.id),nota:v.folio,folio:v.folio,sucursalId:v.sucursal_id,sucursalNombre:v.sucursal_nombre,tallerSucursalId:v.taller_sucursal_id,fecha:v.fecha_iso,hora:v.hora_iso,fechaEntrega:v.fecha_entrega,paciente:v.paciente_nombre||'Público General',cliente:v.paciente_nombre||'Público General',edad:v.paciente_edad||'',telefono:v.paciente_telefono||'',direccion:v.paciente_direccion||'',vendedor:v.vendedor||'',total:Number(v.total),subtotalArticulos:Number(v.subtotal),descuentoGlobalPorcentaje:globalDiscountPercent,montoDescuentoGlobal:Number((subtotalAfterItemDiscounts*globalDiscountPercent/100).toFixed(2)),montoCobradoAhora:paid,saldoPendiente:v.estado==='CANCELADA'?0:Math.max(0,Number(v.total)-paid),montoCobradoOriginalAntesCancelacion:Number(v.pagado_bruto),estado:v.estado,estadoTaller:v.estado_taller||'',estadoRuta:v.estado_ruta||'',cancelada:v.estado==='CANCELADA',motivoCancelacion:v.motivo_cancelacion||'',requiereFlujoTaller:requiresWorkshop,historialAbonos:payment,abonos:payment,items:saleItems,carrito:saleItems,bitacoraEventos:[],fechaHoraEntrega:v.fecha_entrega||'',flujoTallerCompletado:/entregad/i.test(v.estado_taller||'')};});
    const mappedOrders=orders.map(o=>(ordersBySale.get(String(o.venta_id))||[]).find(x=>x.id===String(o.id))).filter(Boolean);
    const workshopEvents = [...new Map(mappedOrders.flatMap(o=>o.historialEventos.map(e=>({...e,folio:o.folio,sucursalId:o.sucursalId})))
      .map(e=>[[e.folio,e.sucursalId,e.fecha,e.titulo,e.detalle].join('|'),e])).values()];
    res.json({ok:true,ventas:mappedSales,rutas:mappedRoutes,ordenesTaller:mappedOrders,eventosTaller:workshopEvents,abonos:[...paymentsBySale.values()].flat(),siguiente});
  }catch(error){next(error);}
});

module.exports=router;
