package middlewares

import "net/http"

// MaxRequestBodyBytes caps every request body. The largest legitimate payload
// is a bulk import of 500 encrypted vault items, which fits well within 8 MiB.
const MaxRequestBodyBytes int64 = 8 << 20

// WithSecurityHeaders sets defensive response headers and caps request body
// size. The API only ever serves JSON, so the CSP forbids loading anything and
// framing the response. HSTS is only sent in production, where the API is
// served over HTTPS; sending it from a plain-HTTP localhost would be ignored
// at best and sticky at worst.
func WithSecurityHeaders(hsts bool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		h.Set("Cache-Control", "no-store")
		if hsts {
			h.Set("Strict-Transport-Security", "max-age=63072000; includeSubDomains")
		}

		if r.Body != nil {
			r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodyBytes)
		}
		next.ServeHTTP(w, r)
	})
}
