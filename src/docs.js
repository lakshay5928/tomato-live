const id = { type: 'string' }, num = { type: 'number' };
const point = { lat: num, lng: num };
const routes = [
  ['post', '/api/auth/register', { email: id, password: id, role: id, location: { type: 'object' } }],
  ['post', '/api/auth/login', { email: id, password: id }],
  ['post', '/api/eval/actors', { riders: num, restaurants: num, customers: num, near: { type: 'object' }, rider_capacity: num }],
  ['post', '/api/orders', { restaurant_id: id, total: num, drop: { type: 'object' } }, ['Idempotency-Key']],
  ['get', '/api/orders/{id}'], ['post', '/api/orders/{id}/status', { status: id }], ['get', '/api/orders/{id}/track'],
  ['post', '/api/riders/{id}/location', point], ['get', '/api/riders/{id}/offers'],
  ['post', '/api/riders/{id}/offers/{offerId}/accept'],
  ['post', '/api/payments/webhook', { id, type: id, data: { type: 'object' } }, ['X-Signature']],
  ['get', '/api/ops/delays'], ['get', '/api/ops/overview'], ['get', '/api/ops/surge'],
  ['get', '/api/ops/orders/{id}/explanation'], ['post', '/api/ops/ask', { question: id }],
  ['post', '/api/support/ask', { order_id: id, question: id }]
];
const paths = {};
for (const [method, path, body, headers = []] of routes) {
  const params = [...[...path.matchAll(/{(\w+)}/g)].map(m => ({ name: m[1], in: 'path', required: true, schema: id })),
    ...headers.map(name => ({ name, in: 'header', required: true, schema: id }))];
  (paths[path] ??= {})[method] = { parameters: params, responses: { 200: { description: 'OK' }, 400: { description: '{error:{code,message}}' } },
    ...(body && { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: body } } } } }) };
}
export const spec = { openapi: '3.0.3', info: { title: 'Tomato Live', version: '1.0.0' }, paths,
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }] };
export const page = `<!doctype html><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css"><div id="ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#ui'})</script>`;
