import { Innertube, Platform } from 'youtubei.js'

// youtubei.js needs a JS evaluator to decipher YouTube's signature/throttling params.
Platform.shim.eval = async (data) => new Function(data.output)()

// Reuse the Innertube client across warm serverless invocations to avoid
// re-fetching YouTube's player config on every request.
let ytClientPromise = null
function getYtClient() {
  if (!ytClientPromise) ytClientPromise = Innertube.create({ retrieve_player: true }).catch(error => {
      ytClientPromise = null
      throw error
    })
  return ytClientPromise
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')

  if (req.method === 'OPTIONS') return res.status(200).end()

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' })
  const url = typeof req.query.url === 'string' ? req.query.url.trim() : ''
  if (!url) return res.status(400).json({ error: 'Missing url parameter.' })
  let parsed
  try { parsed = new URL(url) } catch {
    return res.status(400).json({ error: 'Please paste a valid video URL.' })
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return res.status(400).json({ error: 'Please paste a valid video URL.' })
  }
  const host = parsed.hostname.toLowerCase()
  const belongsTo = domain => host === domain || host.endsWith('.' + domain)
  if (belongsTo('tiktok.com')) return resolveTikTok(url, res)
  if (belongsTo('instagram.com')) return resolveInstagram(url, res)
  if (belongsTo('youtube.com') || host === 'youtu.be') return resolveYouTube(url, res)

  return res.status(400).json({ error: 'Unsupported URL. Please paste a TikTok, Instagram, or YouTube Shorts link.' })
}

async function resolveTikTok(url, res) {
  const toAbs = (u) => (u && !u.startsWith('http') ? 'https://www.tikwm.com' + u : u)
  try {
    const r = await fetch('https://www.tikwm.com/api/', {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ url, hd: 1 }).toString(),
    })
    const json = await r.json()
    if (json.code !== 0 || !json.data) {
      return res.status(422).json({ error: json.msg || 'Could not resolve this TikTok video. Make sure the video is public.' })
    }
    const d = json.data
    if (!d.hdplay && !d.play) return res.status(422).json({ error: 'This TikTok does not contain a downloadable video.' })
    return res.status(200).json({
      platform: 'tiktok',
      title: d.title || 'TikTok Video',
      thumbnail: toAbs(d.cover) || null,
      videoUrl: toAbs(d.hdplay || d.play) || null,
      videoUrlWm: toAbs(d.wmplay) || null,
      author: d.author?.nickname || d.author?.unique_id || '',
      duration: d.duration || null,
    })
  } catch (err) {
    return res.status(500).json({ error: 'TikTok resolution failed: ' + err.message })
  }
}

async function resolveInstagram(url, res) {
  try {
    const m = url.match(/instagram\.com\/(p|reel|tv)\/([A-Za-z0-9_-]+)/i)
    if (!m) {
      return res.status(400).json({ error: 'Could not parse this Instagram link. Paste a link to a public reel or post.' })
    }
    const [, type, shortcode] = m

    const r = await fetch(`https://www.instagram.com/${type}/${shortcode}/embed/captioned/`, {
      signal: AbortSignal.timeout(20000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    })
    if (!r.ok) {
      return res.status(422).json({ error: 'Could not load this Instagram post. Make sure it is public.' })
    }
    const html = await r.text()

    const typename = extractIgField(html, /__typename\\":\\"(.*?)\\"/)
    if (typename === 'GraphSidecar') {
      return res.status(422).json({ error: 'This is a multi-photo/video carousel post. ClipSave currently supports single reels and videos only.' })
    }
    if (typename !== 'GraphVideo') {
      return res.status(422).json({ error: 'This Instagram post does not contain a video. Photo downloads are not supported yet.' })
    }

    const videoUrl = extractIgField(html, /video_url\\":\\"(.*?)\\"/)
    if (!videoUrl) {
      return res.status(422).json({ error: 'Could not extract this Instagram video. The post may be private or deleted.' })
    }
    const displayUrl = extractIgField(html, /display_url\\":\\"(.*?)\\"/)
    const author = extractIgField(html, /owner\\":\{[\s\S]*?username\\":\\"(.*?)\\"/)
    const caption = extractIgField(html, /edge_media_to_caption\\":\{\\"edges\\":\[\{\\"node\\":\{\\"text\\":\\"(.*?)\\"/)

    return res.status(200).json({
      platform: 'instagram',
      title: caption ? caption.slice(0, 200) : 'Instagram Video',
      thumbnail: displayUrl || null,
      videoUrl,
      author: author || '',
      duration: null,
    })
  } catch (err) {
    return res.status(500).json({ error: 'Instagram resolution failed: ' + err.message })
  }
}

// Instagram's embed page double-escapes its embedded JSON (once as JSON, once
// to embed that JSON as a JS string literal), so unescape up to twice.
function unescapeIg(raw) {
  if (raw == null) return null
  let s = raw
  for (let i = 0; i < 2; i++) {
    try { s = JSON.parse('"' + s + '"') } catch { break }
  }
  return s
}

function extractIgField(html, pattern) {
  const m = html.match(pattern)
  return m ? unescapeIg(m[1]) : null
}

async function resolveYouTube(url, res) {
  try {
    const id = extractYouTubeId(url)
    if (!id) {
      return res.status(400).json({ error: 'Could not parse this YouTube link. Paste a YouTube Shorts or video link.' })
    }

    const yt = await getYtClient()
    let info
    let best
    for (const client of ['ANDROID', 'MWEB', 'WEB']) {
      try {
        const candidate = await yt.getInfo(id, { client })
        best = (candidate.streaming_data?.formats || [])
          .filter(f => f.has_audio && f.has_video && f.mime_type?.includes('video/mp4'))
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0]
        if (best) { info = candidate; break }
      } catch { /* Try another supported client before reporting unavailable. */ }
    }
    if (!best) {
      return res.status(422).json({ error: 'Could not find a downloadable version of this YouTube video.' })
    }

    const videoUrl = (await best.decipher(yt.session.player)).toString()
    const thumbs = info.basic_info.thumbnail || []

    return res.status(200).json({
      platform: 'youtube',
      title: info.basic_info.title || 'YouTube Video',
      thumbnail: thumbs[thumbs.length - 1]?.url || null,
      videoUrl,
      author: info.basic_info.author || '',
      duration: info.basic_info.duration || null,
    })
  } catch (err) {
    return res.status(500).json({ error: 'YouTube resolution failed: ' + err.message })
  }
}

function extractYouTubeId(url) {
  const patterns = [
    /youtube\.com\/shorts\/([A-Za-z0-9_-]{11})/,
    /youtu\.be\/([A-Za-z0-9_-]{11})/,
    /[?&]v=([A-Za-z0-9_-]{11})/,
  ]
  for (const p of patterns) {
    const m = url.match(p)
    if (m) return m[1]
  }
  return null
}
