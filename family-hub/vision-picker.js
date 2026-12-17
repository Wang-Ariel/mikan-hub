'use strict';

const { createHash } = require('node:crypto');
const client = require('./vision-client');

const VERSION = 'pick-1';
const ROUTE = '/api/family/photos/settings/vision';
const BILLION = 1e9; // 以纳美元计，避免小额请求反复舍入。
const number = (value, max) => {
  if (!['number', 'string'].includes(typeof value) || !/^\d+(?:\.\d{1,6})?$/.test(String(value)) || Number(value) > max) throw Error('number');
  return Number(value);
};
function validate(input) {
  const { provider, model, apiKey, apiVersion, preferColorGraded } = input;
  const endpoint = input.endpoint === '' ? '' : client.endpoint(input.endpoint);
  if (!['off', 'azure', 'openai'].includes(provider) || typeof preferColorGraded !== 'boolean' ||
      typeof model !== 'string' || !/^[\w][\w./:@-]{0,159}$|^$/.test(model) ||
      typeof apiVersion !== 'string' || !/^[\w.-]{1,64}$/.test(apiVersion) ||
      typeof apiKey !== 'string' || !/^[!-~]{0,4096}$/.test(apiKey) ||
      (provider !== 'off' && (!endpoint || !model)) || (provider === 'azure' && (!apiKey || model.includes('/')))) throw Error('config');
  return { provider, endpoint, model, apiKey, apiVersion, preferColorGraded, monthlyBudgetUsd: number(input.monthlyBudgetUsd, 100000) };
}
function defaults(env) {
  const pref = (env.VISION_PREFER_COLOR_GRADED || 'true').toLowerCase();
  return validate({ provider: env.VISION_PROVIDER || 'off', endpoint: env.VISION_ENDPOINT || '', model: env.VISION_MODEL || '',
    apiVersion: env.VISION_API_VERSION || '2024-10-21', apiKey: env.VISION_API_KEY || '',
    preferColorGraded: { true: true, false: false }[pref], monthlyBudgetUsd: env.VISION_MONTHLY_BUDGET_USD || '5' });
}
function pricing(env) {
  return {
    input: number(env.VISION_INPUT_USD_PER_M || '0.50', 10000),
    output: number(env.VISION_OUTPUT_USD_PER_M || '2.00', 10000),
    fallback: Math.max(1, Math.round(number(env.VISION_FALLBACK_USD || '0.0015', 100) * BILLION)),
  };
}
function cost(price, usage) {
  const input = usage?.prompt_tokens, output = usage?.completion_tokens;
  if (![input, output].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100000000) || !input) return price.fallback;
  return Math.ceil((input * price.input + output * price.output) * 1000);
}
function cacheKey(scope, ids, prefer) {
  return createHash('sha256').update(JSON.stringify([scope, [...ids].sort(), VERSION, prefer])).digest('hex');
}

// 启动和只读部署探针共享同一套校验；仅应用允许降级，探针必须看见配置错误。
function loadConfig(stored, env) {
  if (!stored) return { config: defaults(env), envKey: true };
  const saved = JSON.parse(stored.v);
  const envKey = saved.envKey === true;
  if (envKey) {
    // 不把环境密钥复制进数据卷，也不能将轮换后的密钥转发到旧地址。
    if (saved.endpoint !== (env.VISION_ENDPOINT ? client.endpoint(env.VISION_ENDPOINT) : '') ||
        saved.provider !== (env.VISION_PROVIDER || 'off')) throw Error('changed');
    saved.apiKey = env.VISION_API_KEY || '';
  }
  return { config: validate(saved), envKey };
}

function createPicker(db, { env = process.env, now = Date.now, send = client.send, delay = 2500, prepare, discover }) {
  db.exec(`CREATE TABLE IF NOT EXISTS vision_picks (
      cache_key TEXT PRIMARY KEY, best_id TEXT, reason TEXT
    );
    CREATE TABLE IF NOT EXISTS vision_month (
      month TEXT PRIMARY KEY, nanos INTEGER NOT NULL
    );`);
  const find = db.prepare('SELECT best_id,reason FROM vision_picks WHERE cache_key=?');
  const readMonth = db.prepare('SELECT nanos FROM vision_month WHERE month=?');
  const adjust = db.prepare(`INSERT INTO vision_month(month,nanos) VALUES (?,?)
    ON CONFLICT(month) DO UPDATE SET nanos=nanos+excluded.nanos`);
  const month = () => new Date(now()).toISOString().slice(0, 7);
  const spent = m => readMonth.get(m)?.nanos || 0;
  const pending = new Map();
  let config, price, timer, sweepTimer, busy = false, stopped = false, pausedUntil = 0;
  let generation = 0, scanning = false, rescan = false;
  const stored = db.prepare("SELECT v FROM app_kv WHERE k='vision'").get();
  let fromEnv = !stored, envKey = fromEnv;
  try {
    price = pricing(env);
    ({ config, envKey } = loadConfig(stored, env));
  } catch { config = defaults({}); envKey = false; }

  function settings() {
    const { provider, endpoint, model, apiVersion, preferColorGraded, monthlyBudgetUsd } = config;
    const utcMonth = month();
    return { provider, endpoint, model, apiVersion, preferColorGraded, monthlyBudgetUsd,
      keyConfigured: Boolean(config.apiKey), fromEnv, utcMonth, spentUsd: spent(utcMonth) / BILLION };
  }
  function draft(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(k => !['provider','endpoint','model','apiVersion','apiKey','clearKey','preferColorGraded','monthlyBudgetUsd'].includes(k)) ||
        (body.clearKey !== undefined && typeof body.clearKey !== 'boolean') ||
        (body.apiKey !== undefined && typeof body.apiKey !== 'string') || (body.clearKey && body.apiKey)) throw Error('config');
    const same = body.provider === config.provider && body.endpoint === config.endpoint;
    if (!same && config.apiKey && !body.clearKey && !body.apiKey && body.provider !== 'off') throw Error('reenter');
    const apiKey = body.apiKey || (!body.clearKey && same ? config.apiKey : '');
    const next = validate({ ...body, apiVersion: body.apiVersion ?? config.apiVersion, apiKey,
      provider: body.clearKey && body.provider === 'azure' ? 'off' : body.provider });
    return { next, keepEnv: Boolean(envKey && same && apiKey && !body.apiKey) };
  }
  function save(body) {
    if (body?.reset === true && Object.keys(body).length === 1) {
      const next = defaults(env);
      db.prepare("DELETE FROM app_kv WHERE k='vision'").run();
      config = next;
      fromEnv = envKey = true;
    } else {
      const { next, keepEnv } = draft(body);
      db.prepare("INSERT OR REPLACE INTO app_kv(k,v) VALUES ('vision',?)").run(
        JSON.stringify({ ...next, envKey: keepEnv, apiKey: keepEnv ? '' : next.apiKey }));
      config = next;
      fromEnv = false;
      envKey = keepEnv;
    }
    generation++;
    pending.clear();
    clearTimeout(timer);
    timer = null;
    pausedUntil = 0;
    wake();
    return settings();
  }

  function reserve(count = 0) {
    const estimate = cost(price, { prompt_tokens: 1024 + count * 1024, completion_tokens: 128 });
    return Math.max(price.fallback, estimate);
  }
  function allowed(c, m = month(), count = 0) {
    if (!price || c.provider === 'off' || stopped || (c === config && now() < pausedUntil)) return false;
    return spent(m) + reserve(count) <= Math.floor(c.monthlyBudgetUsd * BILLION * 0.96);
  }
  // 先占位再发送。进程中断、超时或已付费的坏 JSON 都保留空结果，不能因刷新而重复付费。
  async function invoke(c, messages, job) {
    const request = client.requestFor(c, messages);
    const m = month(), key = job?.key, reserved = reserve(job?.ids.length);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!allowed(c, m, job?.ids.length) || (key && find.get(key))) throw Error('unavailable');
      if (key) db.prepare('INSERT INTO vision_picks(cache_key) VALUES (?)').run(key);
      adjust.run(m, reserved);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    let data;
    try {
      data = await send(request, AbortSignal.timeout(20000));
    } catch (error) {
      // 明确拒绝的请求可在下次扫描重试。未知结果不重放。
      adjust.run(m, price.fallback - reserved);
      if (key && [400, 401, 403, 404, 429].includes(error.status)) db.prepare('DELETE FROM vision_picks WHERE cache_key=?').run(key);
      if (c === config) {
        pausedUntil = [400, 401, 403, 404].includes(error.status) ? Infinity : now() + 15 * 60000;
        pending.clear();
      }
      throw Error('unavailable');
    }
    adjust.run(m, cost(price, data?.usage) - reserved);
    if (!job) return Boolean(data?.choices?.[0]?.message?.content);
    const pick = client.parsePick(data, job.ids);
    if (pick) db.prepare('UPDATE vision_picks SET best_id=?,reason=? WHERE cache_key=?').run(pick.bestAssetId, pick.reason, key);
    else if (c === config) pausedUntil = now() + 15 * 60000;
  }
  async function test(body) {
    const { next } = draft(body);
    if (busy || !allowed(next) || !allowed({ ...next, monthlyBudgetUsd: config.monthlyBudgetUsd })) throw Error('unavailable');
    busy = true;
    try { return await invoke(next, [{ role: 'user', content: '仅回复 JSON 对象 {"ok":true}' }]); }
    finally { busy = false; schedule(); }
  }
  function observe(scope, groups) {
    if (stopped || config.provider === 'off') return;
    try {
      const enqueue = allowed(config);
      for (const { data, marker, stamp } of groups) {
        if (data.kind !== 'similar' || data.assets.length < 2 || data.assets.length > 12 || data.assets.some(a => a.type !== 'IMAGE')) continue;
        const ids = data.assets.map(a => a.id);
        const key = cacheKey(scope.account, ids, config.preferColorGraded);
        const cached = find.get(key);
        if (cached && ids.includes(cached.best_id)) {
          data.recommendedKeepId = cached.best_id;
          data.visionReason = cached.reason;
          data.potentialSavingsBytes = data.assets.reduce((sum, a) => sum + (a.id === cached.best_id ? 0 : a.fileSize), 0);
        } else if (!cached && enqueue && pending.size < 2048) {
          pending.set(key, { key, ...scope, ids, marker, stamp, source: data.duplicateId.split('-')[1] });
        }
      }
      schedule();
    } catch { /* 可选缓存故障不影响本地整理。 */ }
  }
  function schedule() {
    if (!stopped && !busy && !timer && pending.size) timer = setTimeout(run, delay).unref();
  }
  async function run() {
    timer = null;
    const job = pending.values().next().value;
    if (busy || stopped || !job) return;
    const c = config;
    busy = true;
    try {
      if (!allowed(c)) return pending.clear();
      if (!allowed(c, month(), job.ids.length)) return;
      if (find.get(job.key)) return;
      const ready = await prepare(job, () => !stopped && c === config);
      if (!ready || stopped || c !== config) return;
      const messages = client.messages(c.preferColorGraded, ready.assets, ready.images);
      await invoke(c, messages, job);
    } catch { /* 无法确认归属、网络异常或额度耗尽时，保留本地推荐。 */ }
    finally {
      if (pending.get(job.key) === job) pending.delete(job.key);
      busy = false;
      schedule();
    }
  }
  function wake() {
    if (!discover || stopped || config.provider === 'off') return;
    if (scanning) { rescan = true; return; }
    scanning = true;
    const epoch = generation;
    setImmediate(async () => {
      try {
        const active = () => epoch === generation && pending.size < 2048 && allowed(config);
        if (active()) await discover(active, observe);
      } catch { /* 下次定时扫描再尝试。 */ }
      finally {
        scanning = false;
        if (rescan) { rescan = false; wake(); }
      }
    });
  }
  function start() {
    wake();
    sweepTimer = setInterval(wake, 15 * 60000).unref();
  }
  function stop() {
    stopped = true;
    pending.clear();
    clearInterval(sweepTimer);
    clearTimeout(timer);
  }
  return { settings, save, test, observe, start, stop };
}

function install(app, { auth, picker, wrap }) {
  const handler = wrap(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie');
    const user = auth(req);
    if (!user || user.isAdmin !== true) return res.status(user ? 403 : 401).json({ message: '仅限家庭管理员' });
    const service = picker();
    if (!service) return res.status(503).json({ message: '云相册未启用' });
    if (req.method === 'GET' || req.method === 'HEAD') return res.json(service.settings());
    if (!req.is('application/json') || req.get('Sec-Fetch-Site') === 'cross-site') return res.sendStatus(403);
    try {
      if (req.method === 'PUT') return res.json(service.save(req.body));
      if (req.method === 'POST' && await service.test(req.body)) return res.json({ ok: true, ...service.settings() });
    } catch { /* 严禁回显上游异常、请求体或密钥。 */ }
    return res.status(400).json({ message: '请检查配置、预算或稍后再试；更换服务需重新输入或清除密钥' });
  });
  app.get(ROUTE, handler);
  app.put(ROUTE, handler);
  app.post(`${ROUTE}/test`, handler);
}

module.exports = { createPicker, install, defaults, loadConfig, cost, pricing, cacheKey };
