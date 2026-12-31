export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  internalError: "internal_error",
  notImplemented: "not_implemented",
})

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

export function errorResponse(message, status, code, extra = {}) {
  const text = String(message ?? "").trim() || "Upstream returned no content."
  const { signIn, errorFields, ...headers } = extra
  const error = errorFields && typeof errorFields === "object" && !Array.isArray(errorFields)
    ? { message: text, type: code, code, status, ...errorFields }
    : { message: text, type: code, code, status }
  return jsonResponse(
    { error },
    status,
    signIn ? { "x-magpie-sign-in": signIn, ...headers } : headers,
  )
}
