// Build-time only. Go serves the same external schema and Swagger assets as the TS Viewer.
const { cpSync, mkdirSync, readdirSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const Fastify = require('fastify');
const { registerViewerDocumentation } = require('../src/viewer/openapi.ts');
const routes = (module) => require('../src/viewer/routes/' + module + '.ts');

// Retain the declared property order for AJV's first-error behavior.
function requestSchema(schema) {
  if (!schema) return undefined;
  const { description, properties, items, ...rest } = schema;
  if (properties) {
    rest.propertyNames = Object.keys(properties);
    rest.properties = Object.fromEntries(
      Object.entries(properties).map(([key, value]) => [key, requestSchema(value)]),
    );
  }
  // Earlier Go readers decode enum as []string; retain that packaging ABI.
  if (Array.isArray(rest.enum)) rest.enum = rest.enum.map(String);
  if (items) rest.items = requestSchema(items);
  return rest;
}
async function build(dir) {
  const app = Fastify();
  await registerViewerDocumentation(app);
  const schemas = {};
  app.addHook('onRoute', ({ method, url, schema = {} }) => {
    if (method === 'HEAD') return;
    const { querystring, params, body, operationId } = schema;
    schemas[method + ' ' + url] = {
      querystring: requestSchema(querystring),
      params: requestSchema(params),
      body: requestSchema(body),
      operationId,
    };
  });
  // These route modules install handlers; only the Swagger asset handlers run
  // during packaging. No pools, provider clients or schedulers are started.
  const context = { app, exportService: {} };
  routes('exports').registerAiExportRoutes(app, context);
  routes('monitor').registerMonitorRoutes(app, context);
  routes('collection').registerCollectionApiRoutes(app, context);
  routes('notification-diagnostics').registerNotificationDiagnosticRoutes(app, context);
  routes('images').registerImageReadRoutes(app, context);
  routes('read-post').registerPostRoute(app, context);
  routes('v1').registerQueryRoutes(app, context, undefined, 'external');
  routes('history').registerHistoryRoutes(app, context);
  const hidden = (name) => require('../src/viewer/contracts/' + name + '.ts');
  for (const contract of [
    ...hidden('auth').authContracts,
    ...hidden('api-tokens').apiTokenContracts,
    ...hidden('application-users').applicationUserContracts,
    ...hidden('accounts').accountContracts,
    ...hidden('onboarding').onboardingContracts,
	...hidden('assets').assetContracts,
    ...hidden('emojis').emojiContracts,
    ...hidden('notify').notifyContracts,
    hidden('admin').refetchFidMetadataContract,
    hidden('admin').getAdminStatsContract,
    hidden('admin').deleteMessagesContract,
    hidden('admin').listTrashMessagesContract,
    hidden('admin').restoreTrashMessagesContract,
    hidden('admin').purgeTrashMessagesContract,
    hidden('admin').listAdminHistoryJobsContract,
    hidden('crawler-status').crawlerStatusContract,
  ]) {
    const { querystring, params, body } = contract.schema;
    schemas[contract.method + ' ' + contract.path] = {
      querystring: requestSchema(querystring),
      params: requestSchema(params),
      body: requestSchema(body),
    };
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'requests.json'), JSON.stringify(schemas));
  const assets = join(dirname(require.resolve('@fastify/swagger-ui/package.json')), 'static');
  for (const file of readdirSync(assets)) {
    cpSync(join(assets, file), join(dir, 'static', file), { recursive: true, preserveTimestamps: true });
  }
  for (const [url, file] of [
    ['/api/docs', 'index.html'],
    ['/api/docs/', 'index-slash.html'],
    ['/api/docs/json', 'openapi.json'],
    ['/api/docs/yaml', 'openapi.yaml'],
    ['/api/docs/static/swagger-initializer.js', 'static/swagger-initializer.js'],
  ]) {
    const result = await app.inject(url);
    if (result.statusCode !== 200) throw new Error(url + ' returned ' + result.statusCode);
    writeFileSync(join(dir, file), result.rawPayload);
  }
  await app.close();
}
build(process.argv[2] || 'dist/viewer-docs').catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
