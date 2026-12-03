// Creates (or replaces) the "jwt-pizza-chaos" alert rule group in Grafana Cloud.
//
//   node grafana/applyAlerts.mjs --print        show the JSON, send nothing
//   GRAFANA_URL=https://<stack>.grafana.net GRAFANA_TOKEN=glsa_... CONTACT_POINT="<name>" \
//     node grafana/applyAlerts.mjs
//
// GRAFANA_TOKEN is a service account token with the Editor role (not the metrics/logs push key).
// CONTACT_POINT is the exact name of the contact point that leads to the OnCall escalation chain.

const PROM = 'grafanacloud-prom';
const LOKI = 'grafanacloud-logs';
const FOLDER = 'jwt-pizza';
const GROUP = 'jwt-pizza-chaos';
const src = 'source="jwt-pizza-service"';
const app = 'component="jwt-pizza-service"';

// noData: what to do when the query returns nothing at all
const rules = [
  {
    title: 'Pizza purchase failures',
    ds: PROM,
    expr: `sum(increase(pizza_failures_total{${src}}[2m]))`,
    op: 'gt',
    threshold: 0,
    for: '0s',
    noData: 'OK',
    summary: 'At least one pizza order failed at the factory in the last 2 minutes. Check the factory logs.',
  },
  {
    title: 'Pizza creation latency high',
    ds: PROM,
    // The gauge reports 0 when there were no orders, so idle intervals are dropped
    expr: `max(avg_over_time((pizza_creation_latency_milliseconds{${src}} > 0)[2m:10s]))`,
    op: 'gt',
    threshold: 2000,
    for: '0s',
    noData: 'OK',
    summary: 'Factory calls average over 2 s (baseline is under 0.5 s).',
  },
  {
    title: 'HTTP 5xx spike',
    ds: LOKI,
    // http logs are level=error exactly when the status is >= 500
    expr: `sum(count_over_time({${app}, type="http", level="error"}[2m])) or vector(0)`,
    op: 'gt',
    threshold: 3,
    for: '0s',
    noData: 'OK',
    summary: 'More than 3 responses with a 5xx status in 2 minutes.',
  },
  {
    title: 'Error log spike',
    ds: LOKI,
    // Bad logins are logged as exceptions with a 4xx statusCode; those are not incidents
    expr: `sum(count_over_time({${app}, level="error"} !~ \`"statusCode":4\\d\\d\` [5m])) or vector(0)`,
    op: 'gt',
    threshold: 5,
    for: '0s',
    noData: 'OK',
    summary: 'More than 5 error logs (excluding 4xx) in 5 minutes.',
  },
  {
    title: 'No traffic',
    ds: PROM,
    // Load balancer health checks are GETs, so only PUT and POST prove that users are active
    expr: `sum(increase(http_requests_total{${src}, method=~"PUT|POST"}[5m]))`,
    op: 'lt',
    threshold: 1,
    for: '2m',
    noData: 'Alerting',
    summary: 'No logins or orders for 5 minutes: service down, metrics stopped, or the traffic script died.',
  },
  {
    title: 'No pizzas sold',
    ds: PROM,
    expr: `sum(increase(pizza_sold_total{${src}}[5m]))`,
    op: 'lt',
    threshold: 1,
    for: '1m',
    noData: 'OK',
    summary: 'Nothing sold for 5 minutes. Catches orders that hang or fail before reaching the factory.',
  },
  {
    title: 'CPU high',
    ds: PROM,
    expr: `max(cpu_usage_percent{${src}})`,
    op: 'gt',
    threshold: 80,
    for: '2m',
    noData: 'OK',
    summary: 'CPU above 80% for 2 minutes.',
  },
  {
    title: 'Memory high',
    ds: PROM,
    expr: `max(memory_usage_percent{${src}})`,
    op: 'gt',
    threshold: 80,
    for: '2m',
    noData: 'OK',
    summary: 'Memory above 80% for 2 minutes.',
  },
];

function toGrafanaRule(r, receiver) {
  const relativeTimeRange = { from: 600, to: 0 };
  return {
    title: r.title,
    ruleGroup: GROUP,
    folderUID: FOLDER,
    condition: 'B',
    data: [
      { refId: 'A', datasourceUid: r.ds, relativeTimeRange, model: { refId: 'A', expr: r.expr, instant: true, range: false, ...(r.ds === LOKI && { queryType: 'instant' }) } },
      { refId: 'B', datasourceUid: '__expr__', relativeTimeRange, model: { refId: 'B', type: 'threshold', expression: 'A', conditions: [{ evaluator: { type: r.op, params: [r.threshold] } }] } },
    ],
    for: r.for,
    noDataState: r.noData,
    execErrState: 'Error',
    labels: { service: 'jwt-pizza-service' },
    annotations: { summary: r.summary },
    notification_settings: { receiver, group_by: ['grafana_folder', 'alertname'], group_wait: '10s' },
  };
}

const { GRAFANA_URL, GRAFANA_TOKEN, CONTACT_POINT } = process.env;
const group = { title: GROUP, folderUid: FOLDER, interval: 60, rules: rules.map((r) => toGrafanaRule(r, CONTACT_POINT ?? '<contact point>')) };

async function call(method, path, body) {
  const res = await fetch(new URL(path, GRAFANA_URL), {
    method,
    body: JSON.stringify(body),
    // Disable provenance so the rules stay editable in the Grafana UI
    headers: { Authorization: `Bearer ${GRAFANA_TOKEN}`, 'Content-Type': 'application/json', 'X-Disable-Provenance': 'true' },
  });
  return { status: res.status, ok: res.ok, text: await res.text() };
}

if (process.argv.includes('--print')) {
  console.log(JSON.stringify(group, null, 2));
} else if (!GRAFANA_URL || !GRAFANA_TOKEN || !CONTACT_POINT) {
  console.error('Set GRAFANA_URL, GRAFANA_TOKEN and CONTACT_POINT (or use --print)');
  process.exitCode = 1;
} else {
  const folder = await call('POST', '/api/folders', { uid: FOLDER, title: 'JWT Pizza' });
  // 409 and 412 mean the folder already exists
  if (!folder.ok && ![409, 412].includes(folder.status)) {
    console.error(`Folder failed: ${folder.status} ${folder.text}`);
    process.exitCode = 1;
  } else {
    const res = await call('PUT', `/api/v1/provisioning/folder/${FOLDER}/rule-groups/${GROUP}`, group);
    console.log(res.ok ? `Applied ${rules.length} alert rules` : `Rules failed: ${res.status} ${res.text}`);
    process.exitCode = res.ok ? 0 : 1;
  }
}
