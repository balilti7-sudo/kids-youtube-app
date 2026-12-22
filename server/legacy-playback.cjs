'use strict'

// Share the exact 194 decision path and rate limiter. No query credentials,
// supplied metadata, URL, previous grant or stream-cache entry can authorize a request.
function legacyPlayback(grant) {
  return async function requirePlayback(req, res, next) {
    res.set('Cache-Control', 'private, no-store')
    if (!req.headers.authorization) return res.sendStatus(401)
    if (!grant) return res.sendStatus(503)
    let status = 200
    let decision
    const capture = {
      set() { return this },
      status(code) { status = code; return this },
      json(body) { decision = body?.decision },
    }
    try {
      await grant({
        headers: { authorization: req.headers.authorization },
        body: {
          video: req.params.videoId,
          device: req.headers['x-safetube-device'] ?? null,
          install: req.headers['x-safetube-install'] ?? null,
        },
      }, capture)
    } catch {
      return res.sendStatus(503)
    }
    if (status !== 200) return res.sendStatus([400,401,403,429].includes(status) ? status : 503)
    if (decision !== 'allowed') return res.sendStatus(403)
    return next()
  }
}
module.exports = { legacyPlayback }
