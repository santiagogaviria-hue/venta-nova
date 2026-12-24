/**
 * core.js — Reporte de ventas NOVA v4 (funciones PURAS)
 * ---------------------------------------------------------------------------
 * Sin servicios de Google ni DOM. El mismo archivo se usa en:
 *   - Apps Script (copiado al final de Code.gs, o como archivo core.gs aparte),
 *   - el navegador (index.html lo carga con <script src="core.js">),
 *   - Node (test.js lo carga con require; ver module.exports al final).
 * Solo usa var y funciones (sin ES modules, sin require) para poder pegarlo
 * tal cual en la consola del navegador.
 *
 * Definiciones (iguales a v3 para que los números no cambien):
 *   Venta     = sum(amount_total) de pos.order, Bs con IVA, neta de reembolsos.
 *   Venta USD = sum(foreign_amount_total) (cada pedido a su propia tasa).
 *   Clientes  = pedidos con amount_total > 0 e is_refund = false.
 *   Ticket    = Venta / Clientes.
 *   Reembolsos= pedidos is_refund = true (cantidad, |Bs|, |USD|).
 *   Unidades por ticket = unidades vendidas (líneas qty > 0, sin pesables) / Clientes.
 */

var CORE_V4 = {
  VERSION: '4.1.0',
  ESTADOS: ['paid', 'done', 'invoiced'],          // verificado en producción (SPEC)
  TZ: 'America/Caracas',
  OFF_MIN: -240,                                  // Caracas = UTC-4 todo el año
  CTX: { lang: 'es_VE', tz: 'America/Caracas', allowed_company_ids: [1, 6, 7, 8] },
  EXCLUIR: ['todos'],                             // cajas de prueba (por nombre)
  // Tienda por config_id (mapa fijo). Si una caja no está aquí, se deduce del nombre "Cx - TIENDA".
  MAPA_TIENDAS: { 1: 'AV. VICTORIA', 2: 'AV. VICTORIA', 3: 'AV. VICTORIA',
    4: 'PUENTE HIERRO', 5: 'PUENTE HIERRO', 6: 'PUENTE HIERRO',
    7: 'LA BANDERA', 8: 'LA BANDERA', 9: 'LA BANDERA' },
  ORDEN_TIENDAS: ['AV. VICTORIA', 'PUENTE HIERRO', 'LA BANDERA'],
  UOM_UNIDAD: 1                                   // uom_id de "Unidades"; otra UdM = pesable
};

/* Posición de cada consulta en la lista que devuelve consultas() (y en los resultados). */
var IDX = { CAJAS: 0, PED_DIA: 1, CLI_DIA: 2, REEMB: 3, HORA_VENTA: 4, HORA_CLI: 5,
  PAGOS: 6, LIN_VEND: 7, LIN_DEV: 8, TASA: 9, CMP_PED: 10, CMP_CLI: 11 };

/* =========================== Fechas y zona horaria =========================== */

var RE_FECHA = /^\d{4}-\d{2}-\d{2}$/;
var RE_FECHAHORA = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/;

function isoOdoo_(d) {
  function z(n) { return (n < 10 ? '0' : '') + n; }
  return d.getUTCFullYear() + '-' + z(d.getUTCMonth() + 1) + '-' + z(d.getUTCDate()) + ' ' +
    z(d.getUTCHours()) + ':' + z(d.getUTCMinutes()) + ':' + z(d.getUTCSeconds());
}

function diasEntre_(a, b) {
  var pa = a.split('-'), pb = b.split('-');
  return Math.round((Date.UTC(+pb[0], +pb[1] - 1, +pb[2]) - Date.UTC(+pa[0], +pa[1] - 1, +pa[2])) / 86400000);
}

function sumarDias_(f, n) {
  var p = f.split('-');
  return isoOdoo_(new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]) + n * 86400000)).substring(0, 10);
}

/** "-0400" -> -240 (formato 'Z' de Utilities.formatDate). */
function offsetMinutos_(z) {
  var s = z.charAt(0) === '-' ? -1 : 1;
  return s * (parseInt(z.substring(1, 3), 10) * 60 + parseInt(z.substring(3, 5), 10));
}

/** Medianoche local (yyyy-MM-dd) -> 'yyyy-MM-dd HH:mm:ss' en UTC, formato de Odoo. */
function localAUtc_(fechaLocal, offMin) {
  var p = fechaLocal.split('-');
  return isoOdoo_(new Date(Date.UTC(+p[0], +p[1] - 1, +p[2], 0, 0, 0) - offMin * 60000));
}

/** 'yyyy-MM-dd HH:mm:ss' (texto de Odoo, UTC) -> milisegundos. */
function msDeOdoo_(s) {
  var m = RE_FECHAHORA.exec(String(s || ''));
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
}

/** Rango local [desde, hasta] (días completos) -> {ini, fin} en UTC; fin exclusivo (día siguiente 00:00 local). */
function rangoUtc(desde, hasta, offMin) {
  return { ini: localAUtc_(desde, offMin), fin: localAUtc_(sumarDias_(hasta, 1), offMin) };
}

/** Valida y ordena el rango. Sin fechas = hoy. Recorta al historial y a hoy. (igual a v3) */
function normalizarRango(desde, hasta, hoyLocal, historialDesde, maxDias) {
  desde = desde || hoyLocal; hasta = hasta || desde;
  if (!RE_FECHA.test(desde) || !RE_FECHA.test(hasta)) return { error: 'Fecha inválida. Usa el formato AAAA-MM-DD.' };
  if (desde > hasta) { var t = desde; desde = hasta; hasta = t; }
  if (hasta > hoyLocal) hasta = hoyLocal;
  if (desde < historialDesde) desde = historialDesde;
  if (desde > hasta) return { error: 'El período elegido no tiene ventas (antes del inicio o en el futuro).' };
  var dias = diasEntre_(desde, hasta) + 1;
  if (dias > maxDias && desde !== historialDesde) return { error: 'El período es muy largo (máximo ' + maxDias + ' días).' };
  return { desde: desde, hasta: hasta, dias: dias };
}

/** Rango anterior de igual duración: 1-dic..21-dic (21 días) -> 10-nov..30-nov. */
function rangoAnterior(desde, hasta) {
  var n = diasEntre_(desde, hasta) + 1;
  return { desde: sumarDias_(desde, -n), hasta: sumarDias_(desde, -1) };
}

/**
 * Período de comparación.
 *   modo 'ant' = rango anterior de igual duración; 'sem' = mismas fechas 7 días antes; 'no' = sin comparación.
 * Si el período incluye HOY, la comparación se corta en el mismo tiempo transcurrido
 * (hoy hasta las 10:35 se compara con ayer hasta las 10:35), para no comparar un día a medias con uno completo.
 * ahoraUtc: 'yyyy-MM-dd HH:mm:ss' UTC (solo se usa si el rango incluye hoy).
 */
function rangoComparacion(rango, modo, hoyLocal, ahoraUtc, offMin) {
  if (!modo || modo === 'no') return null;
  var r = modo === 'sem' ? { desde: sumarDias_(rango.desde, -7), hasta: sumarDias_(rango.hasta, -7) }
    : rangoAnterior(rango.desde, rango.hasta);
  var u = rangoUtc(r.desde, r.hasta, offMin);
  var out = { desde: r.desde, hasta: r.hasta, modo: modo === 'sem' ? 'sem' : 'ant', iniUtc: u.ini, finUtc: u.fin, parcial: false };
  if (hoyLocal && rango.hasta >= hoyLocal && ahoraUtc) {
    var iniAct = msDeOdoo_(localAUtc_(rango.desde, offMin));
    var transcurrido = msDeOdoo_(ahoraUtc) - iniAct;
    var corte = msDeOdoo_(u.ini) + transcurrido;
    if (transcurrido > 0 && corte < msDeOdoo_(u.fin)) {
      out.finUtc = isoOdoo_(new Date(corte));
      out.parcial = true;
      out.hastaHora = horaMinLocal_(out.finUtc, offMin);
    }
  }
  return out;
}

function horaMinLocal_(utc, offMin) {
  var d = new Date(msDeOdoo_(utc) + offMin * 60000);
  return isoOdoo_(d).substring(11, 16);
}

/**
 * Valor de un grupo date_order:day -> 'yyyy-MM-dd' local.
 * Odoo con context.tz devuelve [inicio_del_día_en_UTC, etiqueta] p.ej. ["2026-12-20 04:00:00","20 dic. 2026"].
 * Si viene solo la fecha ('2026-12-20') o una medianoche sin hora ('... 00:00:00'), se toma la fecha tal cual:
 * en Caracas (UTC-4) un día local nunca empieza a las 00:00 UTC, así que no hay ambigüedad.
 */
function diaLocal_(valor, offMin) {
  var v = Array.isArray(valor) ? valor[0] : valor;
  v = String(v || '');
  if (RE_FECHA.test(v)) return v;
  var ms = msDeOdoo_(v);
  if (isNaN(ms)) return v.substring(0, 10);
  if (/ 00:00(:00)?$/.test(v) && offMin !== 0) return v.substring(0, 10);
  return isoOdoo_(new Date(ms + offMin * 60000)).substring(0, 10);
}

/**
 * Valor de un grupo date_order:hour -> hora local 0..23.
 * Odoo devuelve [utc, etiqueta], p.ej. ["2026-12-20 12:00:00","08:00 20 dic."] -> 8 (Caracas = UTC-4).
 * Respaldo: si no hay fecha UTC legible, se lee la hora de la etiqueta ("08:00 ...", "8:00 p. m.").
 */
function horaLocal(valor, offMin) {
  var utc = Array.isArray(valor) ? valor[0] : valor;
  var ms = msDeOdoo_(utc);
  if (!isNaN(ms)) return new Date(ms + offMin * 60000).getUTCHours();
  var et = String(Array.isArray(valor) ? valor[1] : valor || '');
  var m = /(\d{1,2}):\d{2}/.exec(et);
  if (!m) return -1;
  var h = +m[1];
  if (/p\.?\s?m/i.test(et) && h < 12) h += 12;
  if (/a\.?\s?m/i.test(et) && h === 12) h = 0;
  return h;
}

/* =============================== Cajas y tiendas =============================== */

function sinAcentos_(t) {
  return String(t || '').normalize ? String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '') : String(t || '');
}

/** "C1 - AV. VICTORIA" / "C1- AV. VICTORIA" / "C1 AV. VICTORIA" -> "AV. VICTORIA" */
function tiendaDeCaja(nombre) {
  var s = String(nombre || '').trim();
  var t = s.replace(/^C\s*\d+\s*[-–]?\s*/i, '').trim();
  if (t === s && s.indexOf(' - ') > 0) t = s.split(' - ').slice(1).join(' - ').trim();
  return t.toUpperCase();
}

/** Tienda de una caja: primero el mapa fijo por config_id, si no está, por el nombre. */
function tiendaPorCaja(id, nombre, mapa) {
  mapa = mapa || CORE_V4.MAPA_TIENDAS;
  return mapa[id] || tiendaDeCaja(nombre) || 'SIN TIENDA';
}

/** Variantes de mayúsculas de los nombres a excluir (el dominio 'not in' de Odoo es sensible a mayúsculas). */
function variantesExcluir(excl) {
  var out = [];
  (excl || []).forEach(function (x) {
    x = String(x);
    [x, x.toLowerCase(), x.toUpperCase(), x.charAt(0).toUpperCase() + x.slice(1).toLowerCase()].forEach(function (v) {
      if (out.indexOf(v) === -1) out.push(v);
    });
  });
  return out;
}

function esExcluida_(nombre, excl) {
  var n = String(nombre || '').trim().toLowerCase();
  return (excl || []).some(function (x) { return String(x).trim().toLowerCase() === n; });
}

/* =============================== Medios de pago =============================== */

/**
 * Nombre de método de pago de Odoo -> nombre normalizado (sin la caja/tienda del sufijo).
 *   "EFECTIVO BS C1- AV. VICTORIA" -> "Efectivo Bs"      "EFECTIVO USD C2- LA BANDERA" -> "Efectivo USD"
 *   "PGMOVIL SITEF" -> "Pago móvil SITEF"                "PDV BANESCO" -> "Punto de venta Banesco"
 *   "TRANSF. BANESCO" -> "Transferencia Banesco"
 */
function normalizarMetodo(nombre) {
  var s = sinAcentos_(String(nombre || '')).toUpperCase().trim();
  s = s.replace(/\s+C\s*\d+\s*[-–].*$/, '').replace(/\s+-\s+.*$/, '').trim();
  var banco = /SITEF/.test(s) ? 'SITEF' : /BANESCO/.test(s) ? 'Banesco' : /MERCANTIL/.test(s) ? 'Mercantil' : '';
  function con(b) { return b + (banco ? ' ' + banco : ''); }
  if (/EFECTIVO|CASH/.test(s)) return /USD|DIVISA|\$|DOLAR/.test(s) ? 'Efectivo USD' : 'Efectivo Bs';
  if (/PG\.?\s*MOVIL|PAGO\s*MOVIL|P\.?\s*MOVIL/.test(s)) return con('Pago móvil');
  if (/\bPDV\b|PUNTO/.test(s)) return con('Punto de venta');
  if (/TRANSF/.test(s)) return con('Transferencia');
  if (/ZELLE/.test(s)) return 'Zelle';
  return s ? s.charAt(0) + s.slice(1).toLowerCase() : 'Sin método';
}

/** Moneda del método (para la mezcla Bs/USD). */
function monedaMetodo(metodoNormalizado) {
  return /USD|Zelle/.test(metodoNormalizado) ? 'USD' : 'Bs';
}

/* ================================== Consultas ================================== */

function ctx_(ctx, extra) {
  var c = {}, k, base = ctx || CORE_V4.CTX;
  for (k in base) c[k] = base[k];
  for (k in (extra || {})) c[k] = extra[k];
  return c;
}

/**
 * Lista de llamadas [[modelo, método, body], ...] tal como se envían a POST /json/2/<modelo>/<método>.
 *   rango: {desde, hasta, offMin}  (fechas locales; opcional iniUtc/finUtc ya calculados)
 *   comp:  resultado de rangoComparacion() o null (sin comparación -> 10 consultas; con -> 12)
 *   excl:  nombres de cajas a excluir (p.ej. ['todos']) — se aplica a pedidos, pagos y líneas
 *   ctx:   contexto base (lang, tz, allowed_company_ids). Por defecto CORE_V4.CTX.
 *   estados: estados de pos.order que cuentan (por defecto CORE_V4.ESTADOS)
 */
function consultas(rango, comp, excl, ctx, estados) {
  var off = rango.offMin === undefined ? CORE_V4.OFF_MIN : rango.offMin;
  var u = rango.iniUtc ? { ini: rango.iniUtc, fin: rango.finUtc } : rangoUtc(rango.desde, rango.hasta, off);
  var est = estados || CORE_V4.ESTADOS;
  var ex = variantesExcluir(excl === undefined ? CORE_V4.EXCLUIR : excl);
  var c = ctx_(ctx);

  // Dominios con el mismo filtro de estado, fecha y caja, según el camino al pedido de cada modelo.
  function dom(pref, ini, fin) {
    var d = [[pref + 'state', 'in', est], [pref + 'date_order', '>=', ini], [pref + 'date_order', '<', fin]];
    if (ex.length) d.push([pref + 'config_id.name', 'not in', ex]);
    return d;
  }
  var ped = dom('', u.ini, u.fin), lin = dom('order_id.', u.ini, u.fin), pag = dom('pos_order_id.', u.ini, u.fin);
  var cli = [['amount_total', '>', 0], ['is_refund', '=', false]];
  var aggPed = ['amount_total:sum', 'foreign_amount_total:sum', '__count'];
  function frg(modelo, domain, groupby, aggregates) {
    return [modelo, 'formatted_read_group', { domain: domain, groupby: groupby, aggregates: aggregates, context: c }];
  }

  var L = [];
  L[IDX.CAJAS] = ['pos.config', 'search_read', { domain: [], fields: ['id', 'name'], context: c }];
  L[IDX.PED_DIA] = frg('pos.order', ped, ['config_id', 'date_order:day'], aggPed);
  L[IDX.CLI_DIA] = frg('pos.order', ped.concat(cli), ['config_id', 'date_order:day'], ['__count']);
  L[IDX.REEMB] = frg('pos.order', ped.concat([['is_refund', '=', true]]), ['config_id'], aggPed);
  L[IDX.HORA_VENTA] = frg('pos.order', ped, ['config_id', 'date_order:hour'], ['amount_total:sum', '__count']);
  L[IDX.HORA_CLI] = frg('pos.order', ped.concat(cli), ['config_id', 'date_order:hour'], ['__count']);
  L[IDX.PAGOS] = frg('pos.payment', pag, ['session_id.config_id', 'payment_method_id', 'is_change'],
    ['amount:sum', 'foreign_amount:sum', '__count']);
  // Líneas vendidas y devueltas por separado: en las devoluciones Binaural deja qty < 0 con importe positivo.
  L[IDX.LIN_VEND] = frg('pos.order.line', lin.concat([['qty', '>', 0]]), ['product_id', 'order_id.config_id'],
    ['qty:sum', 'price_subtotal_incl:sum']);
  L[IDX.LIN_DEV] = frg('pos.order.line', lin.concat([['qty', '<', 0]]), ['product_id', 'order_id.config_id'],
    ['qty:sum', 'price_subtotal_incl:sum']);
  L[IDX.TASA] = ['res.currency.rate', 'search_read', {
    domain: [['currency_id.name', '=', 'USD'], ['company_id', 'in', [1, false]], ['name', '<=', rango.hasta]],
    fields: ['name', 'inverse_company_rate'], order: 'name desc', limit: 1, context: c
  }];
  if (comp) {
    var pc = dom('', comp.iniUtc, comp.finUtc);
    L[IDX.CMP_PED] = frg('pos.order', pc, ['config_id'], aggPed);
    L[IDX.CMP_CLI] = frg('pos.order', pc.concat(cli), ['config_id'], ['__count']);
  }
  return L;
}

/** ids de producto que aparecieron en las líneas (para leer código, UdM y categoría). */
function idsProductos(resultados) {
  var ids = {};
  (resultados[IDX.LIN_VEND] || []).concat(resultados[IDX.LIN_DEV] || []).forEach(function (g) {
    if (g.product_id) ids[g.product_id[0]] = true;
  });
  return Object.keys(ids).map(Number).sort(function (a, b) { return a - b; });
}

/** Llamadas product.product/read en lotes (para no mandar miles de ids en una sola petición). */
function consultaProductos(ids, ctx, lote) {
  lote = lote || 500;
  var L = [];
  for (var i = 0; i < ids.length; i += lote) {
    L.push(['product.product', 'read', {
      ids: ids.slice(i, i + lote),
      fields: ['default_code', 'name', 'uom_id', 'to_weight', 'categ_id'],
      context: ctx_(ctx, { active_test: false })
    }]);
  }
  return L;
}

/* ================================ Armar respuesta ================================ */

function r2_(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function r3_(n) { return Math.round((Number(n) || 0) * 1000) / 1000; }
function num_(g, k) { return Number(g[k]) || 0; }
function m2o_(v) { return Array.isArray(v) ? v : (v ? [v, String(v)] : null); }

/**
 * Construye el JSON de respuesta de la SPEC (todo con granularidad de caja).
 *   resultados: respuestas de Odoo en el orden de consultas() (IDX)
 *   prods: product.product read [{id, default_code, name, uom_id, to_weight, categ_id}]
 *   cfg: {offMin, excluir, mapaTiendas, periodo:{desde,hasta,dias,incluyeHoy}, comparacion, hoy,
 *         historialDesde, actualizado}
 */
function armar(resultados, prods, cfg) {
  cfg = cfg || {};
  var R = resultados || [];
  var off = cfg.offMin === undefined ? CORE_V4.OFF_MIN : cfg.offMin;
  var excl = cfg.excluir || CORE_V4.EXCLUIR;
  var mapa = cfg.mapaTiendas || CORE_V4.MAPA_TIENDAS;
  var avisos = [];

  // ---- Cajas válidas (excluye las de prueba). Se registran también las que solo aparecen en los grupos.
  var cajas = [], porId = {};
  function registrar(id, nombre) {
    if (!id || porId[id] !== undefined) return;
    if (esExcluida_(nombre, excl)) { porId[id] = null; return; }
    var t = tiendaPorCaja(id, nombre, mapa);
    var porNombre = tiendaDeCaja(nombre);
    if (mapa[id] && porNombre && sinAcentos_(porNombre) !== sinAcentos_(mapa[id]) && /^C\s*\d/i.test(String(nombre))) {
      avisos.push('La caja ' + id + ' "' + nombre + '" está en el mapa como ' + mapa[id] + ' pero su nombre dice ' + porNombre + '.');
    }
    porId[id] = { id: id, nombre: String(nombre), tienda: t };
    cajas.push(porId[id]);
  }
  (R[IDX.CAJAS] || []).forEach(function (c) { registrar(c.id, c.name); });
  [IDX.PED_DIA, IDX.CLI_DIA, IDX.REEMB, IDX.HORA_VENTA, IDX.HORA_CLI, IDX.CMP_PED, IDX.CMP_CLI].forEach(function (i) {
    (R[i] || []).forEach(function (g) { var c = m2o_(g.config_id); if (c) registrar(c[0], c[1]); });
  });
  (R[IDX.PAGOS] || []).forEach(function (g) { var c = m2o_(g['session_id.config_id']); if (c) registrar(c[0], c[1]); });
  [IDX.LIN_VEND, IDX.LIN_DEV].forEach(function (i) {
    (R[i] || []).forEach(function (g) { var c = m2o_(g['order_id.config_id']); if (c) registrar(c[0], c[1]); });
  });
  var ordenT = (cfg.ordenTiendas || CORE_V4.ORDEN_TIENDAS);
  cajas.sort(function (a, b) {
    var ta = ordenT.indexOf(a.tienda), tb = ordenT.indexOf(b.tienda);
    ta = ta < 0 ? 99 : ta; tb = tb < 0 ? 99 : tb;
    if (ta !== tb) return ta - tb;
    if (a.tienda !== b.tienda) return a.tienda < b.tienda ? -1 : 1;
    return a.nombre < b.nombre ? -1 : a.nombre > b.nombre ? 1 : 0;
  });
  function cajaDe(v) { var c = m2o_(v); return c && porId[c[0]] ? c[0] : null; }

  // ---- Totales por caja
  var porCaja = {};
  cajas.forEach(function (c) {
    porCaja[c.id] = { venta: 0, usd: 0, pedidos: 0, clientes: 0, reembolsos: { n: 0, bs: 0, usd: 0 }, unidades: 0 };
  });

  // Pedidos por caja y día (venta neta, USD, pedidos) + clientes por caja y día
  var dias = {};
  function diaDe(g) { return diaLocal_(g['date_order:day'], off); }
  (R[IDX.PED_DIA] || []).forEach(function (g) {
    var id = cajaDe(g.config_id); if (!id) return;
    var d = diaDe(g), k = d + '|' + id;
    var x = dias[k] = dias[k] || { dia: d, cfg: id, venta: 0, usd: 0, pedidos: 0, clientes: 0 };
    x.venta += num_(g, 'amount_total:sum'); x.usd += num_(g, 'foreign_amount_total:sum'); x.pedidos += num_(g, '__count');
    porCaja[id].venta += num_(g, 'amount_total:sum'); porCaja[id].usd += num_(g, 'foreign_amount_total:sum');
    porCaja[id].pedidos += num_(g, '__count');
  });
  (R[IDX.CLI_DIA] || []).forEach(function (g) {
    var id = cajaDe(g.config_id); if (!id) return;
    var d = diaDe(g), k = d + '|' + id;
    var x = dias[k] = dias[k] || { dia: d, cfg: id, venta: 0, usd: 0, pedidos: 0, clientes: 0 };
    x.clientes += num_(g, '__count');
    porCaja[id].clientes += num_(g, '__count');
  });

  // Reembolsos (is_refund = true): montos negativos en Odoo, se reportan en valor absoluto
  (R[IDX.REEMB] || []).forEach(function (g) {
    var id = cajaDe(g.config_id); if (!id) return;
    var rb = porCaja[id].reembolsos;
    rb.n += num_(g, '__count'); rb.bs += Math.abs(num_(g, 'amount_total:sum')); rb.usd += Math.abs(num_(g, 'foreign_amount_total:sum'));
  });

  // Por hora local del día (se acumulan todos los días del período)
  var horas = {};
  function horaDe(g, campo) {
    var id = cajaDe(g.config_id); if (!id) return null;
    var h = horaLocal(g['date_order:hour'], off); if (h < 0) return null;
    var k = h + '|' + id;
    return horas[k] = horas[k] || { hora: h, cfg: id, venta: 0, clientes: 0, pedidos: 0 };
  }
  (R[IDX.HORA_VENTA] || []).forEach(function (g) {
    var x = horaDe(g); if (!x) return;
    x.venta += num_(g, 'amount_total:sum'); x.pedidos += num_(g, '__count');
  });
  (R[IDX.HORA_CLI] || []).forEach(function (g) {
    var x = horaDe(g); if (!x) return;
    x.clientes += num_(g, '__count');
  });

  // Pagos por caja, método normalizado y vuelto (is_change: montos negativos)
  var pagos = {};
  (R[IDX.PAGOS] || []).forEach(function (g) {
    var id = cajaDe(g['session_id.config_id']); if (!id) return;
    var pm = m2o_(g.payment_method_id);
    var met = normalizarMetodo(pm ? pm[1] : '');
    var vuelto = !!g.is_change;
    var k = id + '|' + met + '|' + vuelto;
    var x = pagos[k] = pagos[k] || { cfg: id, metodo: met, moneda: monedaMetodo(met), vuelto: vuelto, bs: 0, usd: 0, n: 0 };
    x.bs += num_(g, 'amount:sum'); x.usd += num_(g, 'foreign_amount:sum'); x.n += num_(g, '__count');
  });

  // Productos
  var info = {};
  (prods || []).forEach(function (p) {
    var uom = m2o_(p.uom_id), cat = m2o_(p.categ_id);
    var ruta = cat ? String(cat[1]) : '';
    info[p.id] = {
      codigo: p.default_code || '', nombre: p.name || '', uom: uom ? uom[1] : '',
      pesable: !!p.to_weight || (uom ? uom[0] !== CORE_V4.UOM_UNIDAD : false),
      categoria: ruta ? ruta.split(' / ').pop() : 'Sin categoría', categoriaRuta: ruta
    };
  });
  var P = {};
  function lineas(lista, dev) {
    (lista || []).forEach(function (g) {
      var pr = m2o_(g.product_id); if (!pr) return;
      var id = cajaDe(g['order_id.config_id']); if (!id) return;
      var x = P[pr[0]] = P[pr[0]] || { id: pr[0], nombre: pr[1], porCaja: {} };
      var c = x.porCaja[id] = x.porCaja[id] || { u: 0, bs: 0, devU: 0, devBs: 0 };
      var q = num_(g, 'qty:sum'), v = num_(g, 'price_subtotal_incl:sum');
      if (dev) { c.devU += Math.abs(q); c.devBs += Math.abs(v); }   // Binaural: qty<0 con importe positivo
      else { c.u += q; c.bs += v; }
    });
  }
  lineas(R[IDX.LIN_VEND], false);
  lineas(R[IDX.LIN_DEV], true);
  var productos = Object.keys(P).map(function (k) {
    var x = P[k], i = info[x.id] || {};
    var neto = 0;
    Object.keys(x.porCaja).forEach(function (cid) {
      var c = x.porCaja[cid];
      c.u = r3_(c.u); c.bs = r2_(c.bs); c.devU = r3_(c.devU); c.devBs = r2_(c.devBs);
      neto += c.bs - c.devBs;
      if (!i.pesable) porCaja[cid].unidades += c.u;   // unidades vendidas (qty>0), sin pesables
    });
    return {
      id: x.id, codigo: i.codigo || '', nombre: String(i.nombre || x.nombre).replace(/^\[[^\]]*\]\s*/, ''),
      uom: i.uom || '', pesable: !!i.pesable, categoria: i.categoria || 'Sin categoría', categoriaRuta: i.categoriaRuta || '',
      porCaja: x.porCaja, _neto: neto
    };
  }).sort(function (a, b) { return b._neto - a._neto; });
  productos.forEach(function (p) { delete p._neto; });

  // Comparación por caja
  var comp = null;
  if (cfg.comparacion) {
    comp = {};
    (R[IDX.CMP_PED] || []).forEach(function (g) {
      var id = cajaDe(g.config_id); if (!id) return;
      var x = comp[id] = comp[id] || { venta: 0, usd: 0, pedidos: 0, clientes: 0 };
      x.venta += num_(g, 'amount_total:sum'); x.usd += num_(g, 'foreign_amount_total:sum'); x.pedidos += num_(g, '__count');
    });
    (R[IDX.CMP_CLI] || []).forEach(function (g) {
      var id = cajaDe(g.config_id); if (!id) return;
      var x = comp[id] = comp[id] || { venta: 0, usd: 0, pedidos: 0, clientes: 0 };
      x.clientes += num_(g, '__count');
    });
    Object.keys(comp).forEach(function (k) { comp[k].venta = r2_(comp[k].venta); comp[k].usd = r2_(comp[k].usd); });
  }

  // Redondeo final y controles de cuadre
  var ctl = { ventaPedidos: 0, pagosNetos: 0, productosNetos: 0 };
  Object.keys(porCaja).forEach(function (k) {
    var c = porCaja[k];
    ctl.ventaPedidos += c.venta;
    c.venta = r2_(c.venta); c.usd = r2_(c.usd); c.unidades = r3_(c.unidades);
    c.reembolsos.bs = r2_(c.reembolsos.bs); c.reembolsos.usd = r2_(c.reembolsos.usd);
  });
  var listaPagos = Object.keys(pagos).map(function (k) { var x = pagos[k]; ctl.pagosNetos += x.bs; x.bs = r2_(x.bs); x.usd = r2_(x.usd); return x; });
  productos.forEach(function (p) { for (var k in p.porCaja) ctl.productosNetos += p.porCaja[k].bs - p.porCaja[k].devBs; });
  ctl.ventaPedidos = r2_(ctl.ventaPedidos); ctl.pagosNetos = r2_(ctl.pagosNetos); ctl.productosNetos = r2_(ctl.productosNetos);
  ctl.difPagos = r2_(ctl.pagosNetos - ctl.ventaPedidos);
  ctl.difProductos = r2_(ctl.productosNetos - ctl.ventaPedidos);

  var tasa = R[IDX.TASA];
  return {
    version: CORE_V4.VERSION,
    periodo: cfg.periodo || null,
    comparacion: cfg.comparacion ? { desde: cfg.comparacion.desde, hasta: cfg.comparacion.hasta, modo: cfg.comparacion.modo,
      parcial: !!cfg.comparacion.parcial, hastaHora: cfg.comparacion.hastaHora || null } : null,
    hoy: cfg.hoy || null,
    historialDesde: cfg.historialDesde || null,
    actualizado: cfg.actualizado || null,
    tasa: tasa && tasa.length ? { fecha: tasa[0].name, bsPorUsd: tasa[0].inverse_company_rate } : null,
    tiendas: cajas.reduce(function (a, c) { if (a.indexOf(c.tienda) < 0) a.push(c.tienda); return a; }, []),
    cajas: cajas,
    porCaja: porCaja,
    porDia: Object.keys(dias).sort().map(function (k) { var x = dias[k]; x.venta = r2_(x.venta); x.usd = r2_(x.usd); return x; }),
    porHora: Object.keys(horas).map(function (k) { var x = horas[k]; x.venta = r2_(x.venta); return x; })
      .sort(function (a, b) { return a.hora - b.hora || a.cfg - b.cfg; }),
    pagos: listaPagos.sort(function (a, b) { return a.cfg - b.cfg || (a.metodo < b.metodo ? -1 : a.metodo > b.metodo ? 1 : 0) || (a.vuelto - b.vuelto); }),
    productos: productos,
    comp: comp,
    control: ctl,
    avisos: avisos
  };
}

/* ============================ Vista filtrada (cliente) ============================ */

/**
 * Aplica los filtros Tienda / Caja sobre la respuesta (en el navegador, sin volver a consultar).
 *   filtro: {tienda: 'ALL' | nombre, caja: 'ALL' | id}
 * Devuelve totales, tiendas, cajas, días, horas (0-23), pagos, productos y categorías del subconjunto.
 */
function vista(datos, filtro) {
  filtro = filtro || {};
  var ti = filtro.tienda || 'ALL', ca = filtro.caja === undefined || filtro.caja === null ? 'ALL' : filtro.caja;
  var sel = (datos.cajas || []).filter(function (c) {
    return (ti === 'ALL' || c.tienda === ti) && (ca === 'ALL' || String(c.id) === String(ca));
  });
  var ids = {}; sel.forEach(function (c) { ids[c.id] = true; });
  var hayComp = !!datos.comp;

  function vacio() { return { venta: 0, usd: 0, pedidos: 0, clientes: 0, unidades: 0, reembolsos: { n: 0, bs: 0, usd: 0 }, comp: hayComp ? { venta: 0, usd: 0, pedidos: 0, clientes: 0 } : null }; }
  function sumar(a, c, cp) {
    a.venta += c.venta; a.usd += c.usd; a.pedidos += c.pedidos; a.clientes += c.clientes; a.unidades += c.unidades;
    a.reembolsos.n += c.reembolsos.n; a.reembolsos.bs += c.reembolsos.bs; a.reembolsos.usd += c.reembolsos.usd;
    if (a.comp && cp) { a.comp.venta += cp.venta; a.comp.usd += cp.usd; a.comp.pedidos += cp.pedidos; a.comp.clientes += cp.clientes; }
  }
  function cerrar(a) {
    a.venta = r2_(a.venta); a.usd = r2_(a.usd); a.unidades = r3_(a.unidades);
    a.reembolsos.bs = r2_(a.reembolsos.bs); a.reembolsos.usd = r2_(a.reembolsos.usd);
    a.ticket = a.clientes ? r2_(a.venta / a.clientes) : 0;
    a.upt = a.clientes ? Math.round(a.unidades / a.clientes * 100) / 100 : 0;
    if (a.comp) {
      a.comp.venta = r2_(a.comp.venta); a.comp.usd = r2_(a.comp.usd);
      a.comp.ticket = a.comp.clientes ? r2_(a.comp.venta / a.comp.clientes) : 0;
    }
    return a;
  }

  var total = vacio(), tiendas = {}, ordenT = [], cajas = [];
  sel.forEach(function (c) {
    var pc = datos.porCaja[c.id], cp = hayComp ? (datos.comp[c.id] || { venta: 0, usd: 0, pedidos: 0, clientes: 0 }) : null;
    if (!pc) return;
    sumar(total, pc, cp);
    if (!tiendas[c.tienda]) { tiendas[c.tienda] = vacio(); tiendas[c.tienda].tienda = c.tienda; ordenT.push(c.tienda); }
    sumar(tiendas[c.tienda], pc, cp);
    var x = vacio(); x.id = c.id; x.nombre = c.nombre; x.tienda = c.tienda; sumar(x, pc, cp);
    cajas.push(cerrar(x));
  });

  var dias = {};
  (datos.porDia || []).forEach(function (d) {
    if (!ids[d.cfg]) return;
    var x = dias[d.dia] = dias[d.dia] || { dia: d.dia, venta: 0, usd: 0, pedidos: 0, clientes: 0 };
    x.venta += d.venta; x.usd += d.usd; x.pedidos += d.pedidos; x.clientes += d.clientes;
  });
  var horas = [];
  for (var h = 0; h < 24; h++) horas.push({ hora: h, venta: 0, clientes: 0, pedidos: 0 });
  (datos.porHora || []).forEach(function (x) {
    if (!ids[x.cfg] || x.hora < 0 || x.hora > 23) return;
    var y = horas[x.hora]; y.venta += x.venta; y.clientes += x.clientes; y.pedidos += x.pedidos || 0;
  });
  horas.forEach(function (y) { y.venta = r2_(y.venta); });

  var pm = {}, vueltos = { bs: 0, usd: 0, n: 0 };
  (datos.pagos || []).forEach(function (p) {
    if (!ids[p.cfg]) return;
    if (p.vuelto) { vueltos.bs += p.bs; vueltos.usd += p.usd; vueltos.n += p.n; }
    var x = pm[p.metodo] = pm[p.metodo] || { metodo: p.metodo, moneda: p.moneda || monedaMetodo(p.metodo), bs: 0, usd: 0, n: 0, vueltoBs: 0 };
    x.bs += p.bs; x.usd += p.usd;          // neto: cobros + vueltos (negativos)
    if (p.vuelto) x.vueltoBs += p.bs; else x.n += p.n;
  });
  var pagos = Object.keys(pm).map(function (k) { var x = pm[k]; x.bs = r2_(x.bs); x.usd = r2_(x.usd); x.vueltoBs = r2_(x.vueltoBs); return x; })
    .sort(function (a, b) { return b.bs - a.bs; });
  vueltos.bs = r2_(vueltos.bs); vueltos.usd = r2_(vueltos.usd);

  var cats = {}, productos = [];
  (datos.productos || []).forEach(function (p) {
    var u = 0, bs = 0, devU = 0, devBs = 0, hay = false;
    for (var k in p.porCaja) {
      if (!ids[k]) continue;
      var c = p.porCaja[k]; hay = true;
      u += c.u; bs += c.bs; devU += c.devU; devBs += c.devBs;
    }
    if (!hay) return;
    var x = { id: p.id, codigo: p.codigo, nombre: p.nombre, uom: p.uom, pesable: p.pesable, categoria: p.categoria,
      u: r3_(u), bs: r2_(bs), devU: r3_(devU), devBs: r2_(devBs), netoU: r3_(u - devU), netoBs: r2_(bs - devBs) };
    productos.push(x);
    cats[x.categoria] = (cats[x.categoria] || 0) + x.netoBs;
  });
  productos.sort(function (a, b) { return b.netoBs - a.netoBs; });
  var categorias = Object.keys(cats).map(function (k) { return { categoria: k, bs: r2_(cats[k]) }; })
    .sort(function (a, b) { return b.bs - a.bs; });

  return {
    cajasSel: sel.map(function (c) { return c.id; }),
    total: cerrar(total),
    tiendas: ordenT.map(function (t) { return cerrar(tiendas[t]); }),
    cajas: cajas,
    porDia: Object.keys(dias).sort().map(function (k) {
      var x = dias[k]; x.venta = r2_(x.venta); x.usd = r2_(x.usd); x.ticket = x.clientes ? r2_(x.venta / x.clientes) : 0; return x;
    }),
    porHora: horas,
    pagos: pagos,
    vueltos: vueltos,
    productos: productos,
    categorias: categorias
  };
}

/** Agrupa una lista [{etiqueta, valor}] en las n primeras + "Otros" (para la dona y el Pareto). */
function topMasOtros(lista, n, campoEt, campoVal) {
  var L = lista.filter(function (x) { return x[campoVal] > 0; });
  if (L.length <= n) return L.map(function (x) { return { et: x[campoEt], v: x[campoVal] }; });
  var top = L.slice(0, n - 1).map(function (x) { return { et: x[campoEt], v: x[campoVal] }; });
  var resto = 0; L.slice(n - 1).forEach(function (x) { resto += x[campoVal]; });
  top.push({ et: 'Otros', v: r2_(resto) });
  return top;
}

/* ================================ Excel (.xlsx) ================================ */

/** Texto -> bytes UTF-8 (sin TextEncoder, para que funcione en cualquier entorno). */
function utf8_(s) {
  var out = [];
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
      var d = s.charCodeAt(i + 1);
      if (d >= 0xDC00 && d <= 0xDFFF) { c = 0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

var CRC_TABLA_ = null;
function crc32_(b) {
  if (!CRC_TABLA_) {
    CRC_TABLA_ = [];
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLA_[n] = c >>> 0;
    }
  }
  var crc = 0xFFFFFFFF;
  for (var i = 0; i < b.length; i++) crc = CRC_TABLA_[(crc ^ b[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/** ZIP sin compresión ("store"). archivos: [{nombre, texto}] -> Uint8Array */
function zipStore(archivos) {
  var partes = [], central = [], offset = 0;
  var hora = 0, fecha = ((2026 - 1980) << 9) | (1 << 5) | 1;   // fecha fija: el contenido no depende del reloj
  function u16(a, v) { a.push(v & 255, (v >>> 8) & 255); }
  function u32(a, v) { a.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); }
  archivos.forEach(function (f) {
    var nom = utf8_(f.nombre), dat = utf8_(f.texto), crc = crc32_(dat);
    var h = [];
    u32(h, 0x04034b50); u16(h, 20); u16(h, 0x0800); u16(h, 0); u16(h, hora); u16(h, fecha);
    u32(h, crc); u32(h, dat.length); u32(h, dat.length); u16(h, nom.length); u16(h, 0);
    var c = [];
    u32(c, 0x02014b50); u16(c, 20); u16(c, 20); u16(c, 0x0800); u16(c, 0); u16(c, hora); u16(c, fecha);
    u32(c, crc); u32(c, dat.length); u32(c, dat.length); u16(c, nom.length); u16(c, 0); u16(c, 0);
    u16(c, 0); u16(c, 0); u32(c, 0); u32(c, offset);
    partes.push(h, nom, dat);
    central.push(c, nom);
    offset += h.length + nom.length + dat.length;
  });
  var tamCentral = 0; central.forEach(function (p) { tamCentral += p.length; });
  var fin = [];
  u32(fin, 0x06054b50); u16(fin, 0); u16(fin, 0); u16(fin, archivos.length); u16(fin, archivos.length);
  u32(fin, tamCentral); u32(fin, offset); u16(fin, 0);
  var todo = partes.concat(central, [fin]), total = 0;
  todo.forEach(function (p) { total += p.length; });
  var out = new Uint8Array(total), pos = 0;
  todo.forEach(function (p) { for (var i = 0; i < p.length; i++) out[pos++] = p[i]; });
  return out;
}

function xmlEsc_(s) {
  return String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function colLetra_(n) {   // 0 -> A, 26 -> AA
  var s = ''; n++;
  while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/**
 * Libro .xlsx (SpreadsheetML mínimo, sin librerías).
 *   hojas: [{nombre, filas: [[celda, ...]], anchos: [n, ...]}]
 *   celda: texto | número | null | {v, b: negrita, f: 'n2'|'n0'|'n3'|'pct'}
 * Devuelve Uint8Array listo para descargar como application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
 */
function xlsxLibro(hojas) {
  var ESTILO = { '': 0, 'b': 1, 'n2': 2, 'bn2': 3, 'n0': 4, 'bn0': 5, 'n3': 6, 'bn3': 7, 'pct': 8, 'bpct': 9 };
  var NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  var RNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  var cab = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  var usados = {};
  var nombres = hojas.map(function (h, i) {
    var n = String(h.nombre || ('Hoja' + (i + 1))).replace(/[\[\]\:\*\?\/\\]/g, ' ').substring(0, 31);
    while (usados[n.toLowerCase()]) n = n.substring(0, 28) + ' ' + (i + 1);
    usados[n.toLowerCase()] = true;
    return n;
  });

  function hojaXml(h) {
    var x = cab + '<worksheet xmlns="' + NS + '">';
    if (h.anchos && h.anchos.length) {
      x += '<cols>' + h.anchos.map(function (w, i) { return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>'; }).join('') + '</cols>';
    }
    x += '<sheetData>';
    (h.filas || []).forEach(function (fila, r) {
      x += '<row r="' + (r + 1) + '">';
      (fila || []).forEach(function (cel, c) {
        if (cel === null || cel === undefined || cel === '') return;
        var o = (typeof cel === 'object') ? cel : { v: cel };
        if (o.v === null || o.v === undefined || o.v === '') return;
        var ref = colLetra_(c) + (r + 1);
        var esNum = typeof o.v === 'number' && isFinite(o.v);
        var s = ESTILO[(o.b ? 'b' : '') + (esNum ? (o.f || '') : '')] || (o.b ? 1 : 0);
        if (esNum) x += '<c r="' + ref + '"' + (s ? ' s="' + s + '"' : '') + '><v>' + o.v + '</v></c>';
        else x += '<c r="' + ref + '" t="inlineStr"' + (s ? ' s="' + s + '"' : '') + '><is><t xml:space="preserve">' + xmlEsc_(o.v) + '</t></is></c>';
      });
      x += '</row>';
    });
    return x + '</sheetData></worksheet>';
  }

  var estilos = cab + '<styleSheet xmlns="' + NS + '">' +
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.000"/></numFmts>' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="10">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="4" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>' +
    '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="3" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>' +
    '<xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="10" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>' +
    '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

  var archivos = [
    { nombre: '[Content_Types].xml', texto: cab + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      hojas.map(function (h, i) { return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'; }).join('') +
      '</Types>' },
    { nombre: '_rels/.rels', texto: cab + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' + RNS + '/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { nombre: 'xl/workbook.xml', texto: cab + '<workbook xmlns="' + NS + '" xmlns:r="' + RNS + '"><sheets>' +
      nombres.map(function (n, i) { return '<sheet name="' + xmlEsc_(n) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>'; }).join('') +
      '</sheets></workbook>' },
    { nombre: 'xl/_rels/workbook.xml.rels', texto: cab + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      hojas.map(function (h, i) { return '<Relationship Id="rId' + (i + 1) + '" Type="' + RNS + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>'; }).join('') +
      '<Relationship Id="rId' + (hojas.length + 1) + '" Type="' + RNS + '/styles" Target="styles.xml"/></Relationships>' },
    { nombre: 'xl/styles.xml', texto: estilos }
  ];
  hojas.forEach(function (h, i) { archivos.push({ nombre: 'xl/worksheets/sheet' + (i + 1) + '.xml', texto: hojaXml(h) }); });
  return zipStore(archivos);
}

/**
 * Hojas del Excel para la vista filtrada: Resumen (cajas + subtotal por tienda + TOTAL), Por día, Por hora,
 * Productos y Pagos. titulo: texto del período y filtro.
 */
function hojasExcel(datos, filtro, titulo) {
  var V = vista(datos, filtro), hayComp = !!datos.comp;
  function B(v, f) { return { v: v, b: true, f: f }; }
  function N(v, f) { return { v: v, f: f }; }
  function varPct(a, b) { return b ? N(a / b - 1, 'pct') : null; }

  var res = [[B('Reporte de ventas NOVA')], [titulo || ''], ['Montos en Bs con IVA. Venta neta de reembolsos. USD = cada pedido a su tasa.'], []];
  var cab = ['Tienda', 'Caja', 'Venta Bs', 'Venta USD', 'Pedidos', 'Clientes', 'Ticket Bs', 'Unidades', 'Unid. por ticket',
    'Reembolsos', 'Reembolsos Bs', 'Reembolsos USD'];
  if (hayComp) cab.push('Venta comparada Bs', 'Variación', 'Clientes comparados');
  res.push(cab.map(function (c) { return B(c); }));
  function fila(t, caja, x, negrita) {
    var f = negrita ? B : N;
    var r = [negrita ? B(t) : t, negrita ? B(caja) : caja, f(x.venta, 'n2'), f(x.usd, 'n2'), f(x.pedidos, 'n0'), f(x.clientes, 'n0'),
      f(x.ticket, 'n2'), f(x.unidades, 'n0'), f(x.upt, 'n2'), f(x.reembolsos.n, 'n0'), f(x.reembolsos.bs, 'n2'), f(x.reembolsos.usd, 'n2')];
    if (hayComp && x.comp) r.push(f(x.comp.venta, 'n2'), varPct(x.venta, x.comp.venta), f(x.comp.clientes, 'n0'));
    return r;
  }
  V.tiendas.forEach(function (t) {
    V.cajas.filter(function (c) { return c.tienda === t.tienda; }).forEach(function (c) { res.push(fila(c.tienda, c.nombre, c, false)); });
    res.push(fila('SUBTOTAL ' + t.tienda, '', t, true));
  });
  res.push(fila('TOTAL', V.tiendas.length > 1 ? V.tiendas.length + ' tiendas' : '', V.total, true));
  if (datos.tasa) { res.push([]); res.push(['Tasa BCV ' + datos.tasa.fecha, '', N(datos.tasa.bsPorUsd, 'n2')]); }
  if (datos.comparacion) {
    res.push(['Comparado con', datos.comparacion.desde + ' a ' + datos.comparacion.hasta + (datos.comparacion.parcial ? ' (hasta las ' + datos.comparacion.hastaHora + ')' : '')]);
  }

  var dia = [[B('Día'), B('Venta Bs'), B('Venta USD'), B('Pedidos'), B('Clientes'), B('Ticket Bs')]];
  V.porDia.forEach(function (d) { dia.push([d.dia, N(d.venta, 'n2'), N(d.usd, 'n2'), N(d.pedidos, 'n0'), N(d.clientes, 'n0'), N(d.ticket, 'n2')]); });
  dia.push([B('TOTAL'), B(V.total.venta, 'n2'), B(V.total.usd, 'n2'), B(V.total.pedidos, 'n0'), B(V.total.clientes, 'n0'), B(V.total.ticket, 'n2')]);

  var hora = [[B('Hora'), B('Venta Bs'), B('Clientes'), B('% de la venta')]];
  V.porHora.forEach(function (h) {
    if (!h.venta && !h.clientes) return;
    hora.push([(h.hora < 10 ? '0' : '') + h.hora + ':00', N(h.venta, 'n2'), N(h.clientes, 'n0'), V.total.venta ? N(h.venta / V.total.venta, 'pct') : null]);
  });

  var pro = [[B('Código'), B('Producto'), B('Categoría'), B('UdM'), B('Cant. vendida'), B('Bs vendidos'), B('Cant. devuelta'),
    B('Bs devueltos'), B('Cant. neta'), B('Bs netos'), B('% de la venta')]];
  var totP = 0; V.productos.forEach(function (p) { totP += p.netoBs; });
  V.productos.forEach(function (p) {
    pro.push([p.codigo, p.nombre, p.categoria, p.uom, N(p.u, 'n3'), N(p.bs, 'n2'), N(p.devU, 'n3'), N(p.devBs, 'n2'),
      N(p.netoU, 'n3'), N(p.netoBs, 'n2'), totP ? N(p.netoBs / totP, 'pct') : null]);
  });

  var pag = [[B('Método'), B('Moneda'), B('Neto Bs'), B('Neto USD'), B('Transacciones'), B('Vueltos Bs'), B('% del cobro')]];
  var totPag = 0; V.pagos.forEach(function (p) { totPag += p.bs; });
  V.pagos.forEach(function (p) {
    pag.push([p.metodo, p.moneda, N(p.bs, 'n2'), N(p.usd, 'n2'), N(p.n, 'n0'), N(p.vueltoBs, 'n2'), totPag ? N(p.bs / totPag, 'pct') : null]);
  });
  pag.push([B('TOTAL'), '', B(r2_(totPag), 'n2'), '', '', B(V.vueltos.bs, 'n2')]);

  return [
    { nombre: 'Resumen', filas: res, anchos: [22, 22, 16, 13, 9, 9, 12, 10, 10, 11, 14, 14, 16, 10, 12] },
    { nombre: 'Por día', filas: dia, anchos: [12, 16, 13, 9, 9, 12] },
    { nombre: 'Por hora', filas: hora, anchos: [8, 16, 9, 12] },
    { nombre: 'Productos', filas: pro, anchos: [14, 42, 22, 10, 12, 14, 12, 14, 12, 14, 10] },
    { nombre: 'Pagos', filas: pag, anchos: [26, 8, 16, 13, 13, 13, 11] }
  ];
}

/* Node: exportar para test.js. En Apps Script y en el navegador 'module' no existe y esto se ignora. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CORE_V4: CORE_V4, IDX: IDX, consultas: consultas, armar: armar, vista: vista, idsProductos: idsProductos,
    consultaProductos: consultaProductos, rangoUtc: rangoUtc, rangoAnterior: rangoAnterior, rangoComparacion: rangoComparacion,
    normalizarRango: normalizarRango, horaLocal: horaLocal, diaLocal_: diaLocal_, normalizarMetodo: normalizarMetodo,
    monedaMetodo: monedaMetodo, tiendaDeCaja: tiendaDeCaja, tiendaPorCaja: tiendaPorCaja, variantesExcluir: variantesExcluir,
    localAUtc_: localAUtc_, sumarDias_: sumarDias_, diasEntre_: diasEntre_, offsetMinutos_: offsetMinutos_,
    topMasOtros: topMasOtros, xlsxLibro: xlsxLibro, hojasExcel: hojasExcel, zipStore: zipStore, crc32_: crc32_, utf8_: utf8_
  };
}
