// Netlify Function: /.netlify/functions/scan-receipt
// Membaca foto struk makan/minum menggunakan Gemini Vision API dan mengembalikan JSON rapi.
// Zero dependency: menggunakan fetch bawaan Node.js 18+.

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const PROMPT = `Kamu adalah asisten pembaca struk (receipt parser) khusus restoran, kafe, dan pesan antar makanan di Indonesia.
Tugasmu: ekstrak semua item makanan & minuman beserta harga total per baris item dari gambar struk ini.

Aturan ketat:
1. Kembalikan HANYA JSON valid dengan struktur persis berikut:
{
  "merchant": "string atau null",
  "items": [
    { "name": "Nama menu", "qty": 1, "price": 25000 }
  ],
  "subtotal": 0,
  "discount": 0,
  "service": 0,
  "tax": 0,
  "tax_percent": 0,
  "total": 0
}
2. Semua nominal uang berupa angka integer Rupiah (tanpa "Rp", tanpa titik/koma ribuan). Contoh: "Rp 25.000" -> 25000.
3. Jika sebuah item memiliki qty > 1 dan harga di struk adalah harga per satuan, kalikan sehingga "price" adalah TOTAL harga untuk baris item tersebut. Jika harga di struk sudah total baris tersebut, pakai angka itu.
4. Jangan masukkan baris subtotal, pajak, PB1, PPN, service charge, diskon, pembulatan, uang tunai/bayar, atau kembalian ke dalam array "items".
5. Jika diskon ada, isi "discount" sebagai angka positif.
6. Hitung "tax_percent" mendekati persentase total (pajak + service) terhadap (subtotal - discount), dibulatkan ke angka bulat terdekat (mis. 0, 10, 11, 15).
7. Jika ada nilai yang tidak tertulis di struk, isi 0 (atau null untuk merchant).
8. Jika gambar bukan struk atau sama sekali tidak terbaca, kembalikan {"merchant": null, "items": [], "subtotal": 0, "discount": 0, "service": 0, "tax": 0, "tax_percent": 0, "total": 0}.`;

function sanitizeNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: JSON_HEADERS, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Metode harus POST.' })
    };
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'GEMINI_API_KEY belum diatur di Environment Variables Netlify.'
      })
    };
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Format request tidak valid.' })
    };
  }

  const imageBase64 = String(body.imageBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  const mimeType = String(body.mimeType || 'image/jpeg').trim();

  if (!imageBase64) {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Gambar struk tidak ditemukan.' })
    };
  }

  if (!mimeType.startsWith('image/')) {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'File harus berupa gambar.' })
    };
  }

  // Batasi ukuran base64 (~4.5 MB raw) agar aman terhadap batas payload Netlify Function
  if (imageBase64.length > 6_000_000) {
    return {
      statusCode: 413,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Ukuran gambar terlalu besar. Coba foto ulang dengan jarak lebih pas.' })
    };
  }

  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: PROMPT },
              {
                inline_data: {
                  mime_type: mimeType,
                  data: imageBase64
                }
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1
        }
      })
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const detail = data?.error?.message || `HTTP ${response.status}`;
      return {
        statusCode: 502,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: `Gagal memproses struk di AI: ${detail}` })
      };
    }

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!rawText) {
      return {
        statusCode: 502,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'AI tidak mengembalikan hasil pembacaan.' })
      };
    }

    let parsed;
    try {
      const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      parsed = JSON.parse(cleaned);
    } catch {
      return {
        statusCode: 502,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Hasil pembacaan struk tidak bisa diurai. Coba foto yang lebih jelas.' })
      };
    }

    const items = Array.isArray(parsed.items)
      ? parsed.items
          .map((item) => ({
            name: String(item?.name || '').trim() || 'Menu',
            qty: Math.max(1, sanitizeNumber(item?.qty) || 1),
            price: sanitizeNumber(item?.price)
          }))
          .filter((item) => item.price > 0)
      : [];

    const result = {
      merchant: parsed.merchant ? String(parsed.merchant).trim() : null,
      items,
      subtotal: sanitizeNumber(parsed.subtotal),
      discount: sanitizeNumber(parsed.discount),
      service: sanitizeNumber(parsed.service),
      tax: sanitizeNumber(parsed.tax),
      tax_percent: sanitizeNumber(parsed.tax_percent),
      total: sanitizeNumber(parsed.total)
    };

    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify(result)
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Terjadi kesalahan saat menghubungi layanan AI.' })
    };
  }
};
