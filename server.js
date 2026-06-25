const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = process.env.PORT || 8788;
const SOURCE_URL = 'https://bi.yjhotel.xyz/dashboard.html';
const FETCH_INTERVAL = 10 * 60 * 1000; // 10min
const FETCH_TIMEOUT = 30000; // 30s for cloud
const SNAPSHOT_FILE = path.join(__dirname, 'data-snapshot.json');

let dashboardData = null;
let isRefreshing = false;

// ─── Data fetch & parse ───
function fetchDashboard() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fetch timeout')), FETCH_TIMEOUT);
    https.get(SOURCE_URL, { headers: { 'Accept-Encoding': 'gzip, deflate' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        clearTimeout(timer);
        https.get(res.headers.location, r2 => {
          let body2 = '';
          r2.on('data', c => body2 += c);
          r2.on('end', () => { clearTimeout(timer); resolve(body2); });
        }).on('error', e => { clearTimeout(timer); reject(e); });
        return;
      }
      let stream = res;
      const enc = res.headers['content-encoding'];
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      let body = '';
      const s = enc ? stream : res;
      if (enc) { stream.on('data', c => body += c); stream.on('end', () => { clearTimeout(timer); resolve(body); }); }
      else { res.on('data', c => body += c); res.on('end', () => { clearTimeout(timer); resolve(body); }); }
    }).on('error', e => { clearTimeout(timer); reject(e); });
  });
}

function parseDashboard(html) {
  // Extract var D = {...};
  const m = html.match(/var\s+D\s*=\s*(\{[\s\S]*?\});?\s*$/m);
  if (!m) throw new Error('Cannot find var D in HTML');
  try { return JSON.parse(m[1]); } catch(e) { throw new Error('JSON parse failed: ' + e.message); }
}

function loadSnapshot() {
  try {
    if (fs.existsSync(SNAPSHOT_FILE)) {
      const d = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
      console.log('[snapshot] loaded from', SNAPSHOT_FILE);
      return d;
    }
  } catch(e) { console.log('[snapshot] load failed:', e.message); }
  return null;
}

function saveSnapshot(data) {
  try {
    fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(data, null, 0));
    console.log('[snapshot] saved', (JSON.stringify(data).length/1024).toFixed(0) + 'KB');
  } catch(e) { console.log('[snapshot] save failed:', e.message); }
}

async function refreshData() {
  if (isRefreshing) return;
  isRefreshing = true;
  try {
    console.log('[fetch] starting from', SOURCE_URL);
    const html = await fetchDashboard();
    const data = parseDashboard(html);
    data._snapshotSource = 'bi.yjhotel.xyz';
    data._snapshotTime = new Date().toISOString().replace('T',' ').substring(0,19);
    dashboardData = data;
    saveSnapshot(data);
    console.log('[fetch] success, collectTime:', data.collectTime);
  } catch(e) {
    console.log('[fetch] failed:', e.message);
    if (!dashboardData) {
      dashboardData = loadSnapshot();
    }
  } finally { isRefreshing = false; }
}

// ─── Store name mapping ───
const NAME_MAP = { '白象街5店': '白象街旗舰店' };
function displayName(name) { return NAME_MAP[name] || name; }

// ─── API helpers ───
function getStoreData(storeName) {
  if (!dashboardData) return null;
  const dn = displayName(storeName);
  const matrix = (dashboardData.storeMatrix || []).find(s =>
    s.bi_name === storeName || displayName(s.bi_name) === dn
  );
  const rooms = dashboardData.storeRoomDetails?.[storeName] || [];
  const orders = (dashboardData.recentOrders || []).filter(o =>
    o.store === storeName || displayName(o.store) === dn
  );
  const cycle = (dashboardData.bookingCycleData || []).filter(o =>
    o.store === storeName || displayName(o.store) === dn
  );
  const alerts = (dashboardData.bookingAlerts || []).filter(a =>
    a.store === storeName || displayName(a.store) === dn
  );
  const advice = (dashboardData.revenueAdvice || []).filter(a =>
    a.store === storeName || displayName(a.store) === dn
  );
  return { matrix, rooms, orders, cycle, alerts, advice, displayName: dn };
}

// ─── HTTP server ───
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // API routes
  if (pathname === '/api/data') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(dashboardData));
    return;
  }

  if (pathname === '/api/stores') {
    if (!dashboardData) { res.writeHead(503); res.end('{"error":"no data"}'); return; }
    const stores = dashboardData.storeMatrix.map(s => ({
      name: s.bi_name,
      displayName: displayName(s.bi_name),
      type: s.type,
      region: s.region,
      day0_occ: s.day0_occ,
      day0_revenue: s.day0_revenue,
      day0_sold: s.day0_sold,
      day0_total: s.day0_total,
      day0_sold_avg: s.day0_sold_avg
    }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ stores, collectTime: dashboardData.collectTime, today: dashboardData.today,
      groupOccupancy: dashboardData.groupOccupancy, groupAvgPrice: dashboardData.groupAvgPrice,
      totalRooms: dashboardData.totalRooms, totalOccupied: dashboardData.totalOccupied, totalRevenue: dashboardData.totalRevenue,
      trendDates: dashboardData.trendDates, trendRates: dashboardData.trendRates,
      regionSummary: dashboardData.regionSummary
    }));
    return;
  }

  if (pathname === '/api/store') {
    const sn = url.searchParams.get('name');
    if (!sn) { res.writeHead(400); res.end('{"error":"missing name"}'); return; }
    const sd = getStoreData(sn);
    if (!sd || !sd.matrix) { res.writeHead(404); res.end('{"error":"store not found"}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      store: sd.matrix,
      displayName: sd.displayName,
      rooms: sd.rooms,
      recentOrders: sd.orders,
      bookingCycleData: sd.cycle,
      alerts: sd.alerts,
      advice: sd.advice,
      // Group-level context
      groupOccupancy: dashboardData.groupOccupancy,
      groupAvgPrice: dashboardData.groupAvgPrice,
      totalRooms: dashboardData.totalRooms,
      totalOccupied: dashboardData.totalOccupied,
      totalRevenue: dashboardData.totalRevenue,
      trendDates: dashboardData.trendDates,
      trendRates: dashboardData.trendRates,
      focusDates: dashboardData.focusDates,
      focusLabels: dashboardData.focusLabels,
      lastWeekDates: dashboardData.lastWeekDates,
      hasHistory: dashboardData.hasHistory,
      lastYearDates: dashboardData.lastYearDates,
      hasLastYear: dashboardData.hasLastYear,
      collectTime: dashboardData.collectTime,
      today: dashboardData.today
    }));
    return;
  }

  // Store trend data with date range support
  if (pathname === '/api/store-trend') {
    const sn = url.searchParams.get('name');
    const startDate = url.searchParams.get('start');
    const endDate = url.searchParams.get('end');
    if (!sn || !startDate || !endDate) { res.writeHead(400); res.end('{"error":"missing name/start/end"}'); return; }
    if (!dashboardData) { res.writeHead(503); res.end('{"error":"no data"}'); return; }

    const dn = displayName(sn);
    const matrix = (dashboardData.storeMatrix || []).find(s =>
      s.bi_name === sn || displayName(s.bi_name) === dn
    );
    if (!matrix) { res.writeHead(404); res.end('{"error":"store not found"}'); return; }

    const totalRooms = matrix.day0_total;
    const focusDates = dashboardData.focusDates || [];
    const today = dashboardData.today;

    // Generate date range
    const dates = [];
    const d = new Date(startDate);
    while (d.toISOString().substring(0,10) <= endDate) {
      dates.push(d.toISOString().substring(0,10));
      d.setDate(d.getDate() + 1);
    }

    // Filter bookingCycleData for this store
    const storeName = matrix.bi_name;
    const cycleData = (dashboardData.bookingCycleData || []).filter(o =>
      o.store === storeName || displayName(o.store) === dn
    );

    // Build trend data for each date
    const trend = dates.map(dt => {
      // Check if this is a focus day (has accurate storeMatrix data)
      const focusIdx = focusDates.indexOf(dt);
      if (focusIdx >= 0 && focusIdx <= 3) {
        // Accurate data from storeMatrix
        return {
          date: dt,
          occ: matrix['day' + focusIdx + '_occ'],
          revenue: matrix['day' + focusIdx + '_revenue'],
          sold: matrix['day' + focusIdx + '_sold'],
          available: matrix['day' + focusIdx + '_available'],
          total: matrix['day' + focusIdx + '_total'],
          sold_avg: matrix['day' + focusIdx + '_sold_avg'],
          source: 'storeMatrix'
        };
      }

      // Fallback: compute from bookingCycleData
      const dayOrders = cycleData.filter(o => o.checkin_date === dt);
      if (dayOrders.length === 0) {
        return { date: dt, occ: null, revenue: 0, sold: 0, available: totalRooms, total: totalRooms, sold_avg: 0, source: 'none' };
      }
      const sold = dayOrders.reduce((s, o) => s + (o.nights || 1), 0);
      const revenue = dayOrders.reduce((s, o) => s + (o.room_fee || 0), 0);
      const occ = totalRooms > 0 ? Math.round(sold / totalRooms * 1000) / 10 : 0;
      const avg = sold > 0 ? Math.round(revenue / sold) : 0;
      return { date: dt, occ, revenue: Math.round(revenue * 100) / 100, sold, available: totalRooms - sold, total: totalRooms, sold_avg: avg, source: 'bookingCycle' };
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ trend, storeName: dn, totalRooms, today }));
    return;
  }

  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK ' + (dashboardData ? dashboardData.collectTime : 'no data'));
    return;
  }

  // Static file serving
  let filePath = pathname === '/' ? '/index.html' : pathname;
  const fullPath = path.join(__dirname, filePath);
  if (!fullPath.startsWith(__dirname)) { res.writeHead(403); res.end(); return; }

  fs.readFile(fullPath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(fullPath);
    const headers = { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' };
    // Prevent proxy/CDN from double-compressing; we serve raw content
    headers['Cache-Control'] = 'no-transform';
    res.writeHead(200, headers);
    res.end(data);
  });
});

// ─── Startup ───
// Cloud-ready: always start immediately, fetch data in background
// Cloud platforms (Render) have startup timeouts, can't wait for fetch
dashboardData = loadSnapshot();
server.listen(PORT, () => {
  console.log(`[server] running on http://localhost:${PORT}`);
  console.log(`[server] data: ${dashboardData ? 'snapshot loaded' : 'pending fetch from ' + SOURCE_URL}`);
});
// First fetch in background - don't block startup
refreshData();
setInterval(refreshData, FETCH_INTERVAL);

process.on('uncaughtException', e => console.error('[uncaught]', e.message));
process.on('unhandledRejection', e => console.error('[unhandled]', e));
