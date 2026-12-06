/** Comma-separated origins from configuration. An entry like `https://*.example.dev` allows one subdomain level. */
export function parseAllowedOrigins(list: string | undefined): string[] {
  return (list ?? '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
}

function originPattern(pattern: string) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+')
  return new RegExp(`^${escaped}$`)
}

export function isAllowedOrigin(origin: string | null, allowed: readonly string[]): origin is string {
  if (!origin) return false
  return allowed.some(pattern => (pattern.includes('*') ? originPattern(pattern).test(origin) : origin === pattern))
}

/**
 * CORS headers for an allowed origin. No credentials: the site runs under COEP `credentialless`, so the chat
 * sends no cookies and the proxy never asks for them.
 */
export function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Expose-Headers': 'x-request-id',
    Vary: 'Origin',
  }
}

export function preflightHeaders(origin: string): Record<string, string> {
  return {
    ...corsHeaders(origin),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '86400',
  }
}
