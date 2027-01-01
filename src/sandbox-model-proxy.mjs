import http from "node:http"

const listenPort = Number(process.env.MODEL_PROXY_PORT || 18765)
const targetHost = String(process.env.MODEL_PROXY_TARGET_HOST || "").trim()
const targetPort = Number(process.env.MODEL_PROXY_TARGET_PORT || 0)

if (!targetHost || !Number.isInteger(targetPort) || targetPort <= 0 || !Number.isInteger(listenPort) || listenPort <= 0) {
  console.error("model proxy configuration is invalid")
  process.exit(1)
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/__ready") {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("ok")
    return
  }
  const upstream = http.request({
    host: targetHost,
    port: targetPort,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, host: `${targetHost}:${targetPort}` },
  }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
    upstreamRes.pipe(res)
  })
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" })
    res.end("model proxy upstream error")
  })
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy()
  })
  req.on("aborted", () => upstream.destroy())
  req.pipe(upstream)
})

server.listen(listenPort, "0.0.0.0")
