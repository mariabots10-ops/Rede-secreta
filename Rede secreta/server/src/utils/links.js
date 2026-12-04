const URL_RE = /https?:\/\/[^\s<>"']+/gi;
const SHORTENERS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'ow.ly', 'buff.ly', 'cutt.ly', 'rebrand.ly', 'shorturl.at']);

// Só assinala sinais conhecidos; não bloqueia nem garante que o destino é seguro.
export function extractLinks(body) {
  const out = [];
  for (const m of body.matchAll(URL_RE)) {
    const raw = m[0].replace(/[.,;:!?)]+$/, '');
    try {
      const u = new URL(raw), host = u.hostname.toLowerCase(), flags = [];
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) flags.push('ip_host');
      if (host.includes('xn--')) flags.push('punycode');
      if (SHORTENERS.has(host)) flags.push('shortener');
      if (u.protocol !== 'https:') flags.push('non_https');
      if (u.username || u.password) flags.push('userinfo');
      out.push({ url: raw, host, flags });
    } catch { /* ignora URLs inválidas */ }
    if (out.length >= 10) break;
  }
  return out;
}
