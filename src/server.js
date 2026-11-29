// 薄 HTTP 适配层：只做 JSON 编解码与用例路由，业务规则全部在 src 各域模块。
// 乘客名单不经过本服务。

import { createServer } from 'node:http';
import { CharterService } from './service.js';
import { loadRecords } from '../inspect.mjs';

export function createApp(service) {
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body, null, 2));
  };

  const readJson = req => new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      // 航司递交整车任务
      if (req.method === 'POST' && parts[0] === 'requests' && parts.length === 1) {
        const body = await readJson(req);
        return send(res, 201, service.submitRequest(body));
      }
      // 报价：可行车辆/司机组合与并单候选
      if (req.method === 'GET' && parts[0] === 'requests' && parts[2] === 'quote') {
        return send(res, 200, service.quote(parts[1], Number(url.searchParams.get('at')) || null));
      }
      // 派车生成承诺
      if (req.method === 'POST' && parts[0] === 'requests' && parts[2] === 'dispatch') {
        const body = await readJson(req);
        return send(res, 201, service.dispatch(parts[1], body));
      }
      // 放弃未开始的本方段
      if (req.method === 'POST' && parts[0] === 'commitments' && parts[2] === 'abandon') {
        const body = await readJson(req);
        return send(res, 200, service.abandon(parts[1], body));
      }
      // 航司逐趟责任视图
      if (req.method === 'GET' && parts[0] === 'airlines' && parts[2] === 'view') {
        return send(res, 200, service.airlineView(parts[1]));
      }
      // 车队回报
      if (req.method === 'POST' && parts[0] === 'facts') {
        const body = await readJson(req);
        return send(res, 201, service.reportFact(body));
      }
      // 值班台：可承诺车辆
      if (req.method === 'GET' && parts[0] === 'duty' && parts[1] === 'open-vehicles') {
        return send(res, 200, service.openVehicles(Number(url.searchParams.get('at'))));
      }
      // 值班台：未证实换班
      if (req.method === 'GET' && parts[0] === 'duty' && parts[1] === 'handovers') {
        return send(res, 200, service.unconfirmedHandovers());
      }
      // 结算
      if (req.method === 'POST' && parts[0] === 'waybills' && parts[2] === 'settle') {
        const body = await readJson(req);
        return send(res, 201, service.settle(parts[1], body));
      }
      // 已结更正
      if (req.method === 'GET' && parts[0] === 'corrections') {
        return send(res, 200, service.corrections());
      }
      if (req.method === 'GET' && parts[0] === 'health') {
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: `无此路由：${req.method} ${url.pathname}` });
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  });
}

if (process.argv[1] && new URL(import.meta.url).href === new URL(`file://${process.argv[1]}`).href) {
  const records = await loadRecords();
  const app = createApp(new CharterService(records));
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`包车服务监听 http://localhost:${port}`));
}
