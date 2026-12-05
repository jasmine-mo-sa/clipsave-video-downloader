import Stripe from 'stripe'

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')

  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' })

  const key = process.env.STRIPE_SECRET_KEY
  if (!key) return res.status(503).json({ error: 'Payments not configured yet.' })

  // Connectivity check — raw fetch to Stripe before using SDK
  try {
    const ping = await fetch('https://api.stripe.com/v1/charges?limit=1', {
      headers: { Authorization: `Bearer ${key}` }
    })
    if (!ping.ok && ping.status === 401) {
      return res.status(401).json({ error: 'Stripe key is invalid or not authorised.' })
    }
  } catch (pingErr) {
    return res.status(502).json({ error: 'Cannot reach Stripe API: ' + pingErr.message })
  }

  try {
    const stripe = new Stripe(key, { maxNetworkRetries: 0, timeout: 8000 })
    const priceId = process.env.STRIPE_PRICE_ID
    const lineItem = priceId
      ? { price: priceId, quantity: 1 }
      : {
          price_data: {
            currency: 'usd',
            product_data: { name: 'Support ClipSave ☕', description: 'Buy the developer a coffee — thank you for using ClipSave!' },
            unit_amount: 300,
          },
          quantity: 1,
        }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [lineItem],
      success_url: `${req.headers.origin || 'https://clipsave-video-downloader.vercel.app'}/?thanks=1`,
      cancel_url: req.headers.origin || 'https://clipsave-video-downloader.vercel.app/',
    })
    return res.status(200).json({ url: session.url })
  } catch (err) {
    return res.status(500).json({ error: err.message, type: err.type, code: err.code, name: err.name })
  }
}
