import worker from "../../packages/worker/index.mjs";

export function onRequest(context) {
  return worker.fetch(context.request, context.env, context);
}
