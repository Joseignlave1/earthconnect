import { type Env, handleRequest } from './proxy.ts'

// Only the handler is exported here: Workers treat every named export of the main module as an entrypoint.
export default {
  fetch: (request: Request, env: Env) => handleRequest(request, env),
}
