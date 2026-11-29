// api/verify-pin.js – Kontrollerar Pappa-PIN på serversidan
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const expectedPin = process.env.ADMIN_PIN || '4321';

    if (String(body.pin || '').trim() === expectedPin) {
      return res.status(200).json({ ok: true });
    }
    return res.status(401).json({ ok: false });
  } catch (err) {
    return res.status(400).json({ ok: false });
  }
};
