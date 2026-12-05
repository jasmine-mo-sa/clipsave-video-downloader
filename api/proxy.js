import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const MEDIA_HOSTS = ['tikwm.com', 'tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'byteoversea.com', 'ibytedtos.com', 'cdninstagram.com', 'fbcdn.net', 'googlevideo.com']
function mediaUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password &&
      MEDIA_HOSTS.some(host => url.hostname === host || url.hostname.endsWith('.' + host)) ? url : null
  } catch { return null }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).send('Method not allowed')
  let url = mediaUrl(typeof req.query.url === 'string' ? req.query.url : '')
  if (!url) return res.status(400).send('Invalid video source')
  const filename = String(req.query.filename || 'video.mp4').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 150)
  const referer = url.hostname.endsWith('googlevideo.com') ? 'https://www.youtube.com/' :
    /cdninstagram\.com|fbcdn\.net/.test(url.hostname) ? 'https://www.instagram.com/' : 'https://www.tikwm.com/'
  try {
    let response
    for (let redirects = 0; redirects <= 5; redirects++) {
      response = await fetch(url, {
        redirect: 'manual', signal: AbortSignal.timeout(50000),
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: referer, Accept: 'video/*,application/octet-stream' },
      })
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      const next = mediaUrl(new URL(response.headers.get('location') || '', url).href)
      await response.body?.cancel()
      if (!next || redirects === 5) return res.status(502).send('Invalid video redirect')
      url = next
    }
    if (!response.ok || !response.body) return res.status(502).send('Video unavailable. Fetch a fresh link and try again.')
    const contentType = response.headers.get('content-type') || ''
    if (!/^(video\/|application\/octet-stream)/i.test(contentType)) {
      await response.body.cancel()
      return res.status(502).send('The source did not return a video')
    }
    res.setHeader('Content-Type', contentType)
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    await pipeline(Readable.fromWeb(response.body), res)
  } catch {
    if (!res.headersSent) res.status(502).send('Download interrupted. Please fetch the video again.')
    else res.destroy()
  }
}
