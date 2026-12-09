const ADMIN_PIN = 'igrajse2025';

export async function adminApi(
  action: string,
  table: string,
  payload?: Record<string, unknown>
) {
  const res = await fetch('/api/admin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${ADMIN_PIN}`,
    },
    body: JSON.stringify({ action, table, ...payload }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Admin API error');
  }

  return res.json();
}

export async function uploadImage(file: File): Promise<string> {
  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${ADMIN_PIN}`,
      'x-filename': file.name,
      'Content-Type': file.type || 'image/jpeg',
    },
    body: file,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Upload failed');
  }

  const { url } = await res.json();
  return url;
}
