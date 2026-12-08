import { put } from '@vercel/blob';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const ADMIN_PIN = process.env.ADMIN_PIN || 'igrajse2025';

export const config = { api: { bodyParser: false } };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-filename');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const auth = (req.headers.authorization ?? '').replace('Bearer ', '');
  if (auth !== ADMIN_PIN) return res.status(401).json({ error: 'Unauthorized' });

  const filename = (req.headers['x-filename'] as string) || `product-${Date.now()}.jpg`;
  const contentType = (req.headers['content-type'] as string) || 'image/jpeg';

  try {
    const blob = await put(`products/${filename}`, req, {
      access: 'public',
      contentType,
    });
    return res.status(200).json({ url: blob.url });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[api/upload]', msg);
    return res.status(500).json({ error: msg });
  }
}
