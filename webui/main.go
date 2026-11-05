package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"image"
	"image/color"
	_ "image/jpeg"
	"image/png"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ── Server-side limits ───────────────────────────────────
// The HTML form controls are a convenience, never a boundary: every value that
// reaches the toqart subprocess is validated here and again in src/main.rs.
const (
	maxUploadBytes  = 10 << 20 // request body / upload limit (10 MiB)
	multipartMemory = 1 << 20  // amount of the upload kept in memory
	maxContentBytes = 4_000    // keep in sync with MAX_CONTENT_BYTES in src/main.rs
	maxQRVersion    = 39       // WebUI uses odd versions only (fuqr itself allows 40)
	maxScale        = 24       // matches the scale control of the WebUI
	maxPadding      = 100      // matches pad_l / pad_r
	maxAspect       = 100_000  // matches x_aspect / y_aspect
	// Upper bound for the Go side pre-processing: a small PNG can decode into a
	// huge RGBA buffer (decompression bomb), so the pixel count is checked first.
	maxInvertPixels = 40_000_000 // ~160 MiB as RGBA

	// Exit code used by src/main.rs for invalid user input.
	toqartInvalidInputExitCode = 2
)

var toqartBinary string
var buildTime string
var appLogger *Logger
var appFooter string

var (
	generateSlots   chan struct{}
	limiter         *rateLimiter
	memLimitMB      int
	generateTimeout time.Duration
)

func main() {
	toqartBinary = findToqartBinary()

	port := "5462"
	var logFmt, logOut, footerPath string
	memLimitMB = 2048
	generateTimeout = 120 * time.Second
	rateLimitPerMin := 60
	maxConcurrent := 4

	for i := 1; i < len(os.Args); i++ {
		switch {
		case os.Args[i] == "--port" && i+1 < len(os.Args):
			port = os.Args[i+1]
			i++
		case os.Args[i] == "--toqart" && i+1 < len(os.Args):
			toqartBinary = os.Args[i+1]
			i++
		case os.Args[i] == "--log":
			logFmt = "plain"
		case strings.HasPrefix(os.Args[i], "--log="):
			logFmt = os.Args[i][6:]
		case os.Args[i] == "--log-out" && i+1 < len(os.Args):
			logOut = os.Args[i+1]
			i++
		case os.Args[i] == "--footer" && i+1 < len(os.Args):
			footerPath = os.Args[i+1]
			i++
		case os.Args[i] == "--mem-limit-mb" && i+1 < len(os.Args):
			memLimitMB = atoi(os.Args[i+1])
			i++
		case os.Args[i] == "--timeout" && i+1 < len(os.Args):
			generateTimeout = time.Duration(atoi(os.Args[i+1])) * time.Second
			i++
		case os.Args[i] == "--rate-limit" && i+1 < len(os.Args):
			rateLimitPerMin = atoi(os.Args[i+1])
			i++
		case os.Args[i] == "--max-concurrent" && i+1 < len(os.Args):
			maxConcurrent = atoi(os.Args[i+1])
			i++
		}
	}

	if maxConcurrent < 1 {
		maxConcurrent = 1
	}
	if maxConcurrent > 64 {
		maxConcurrent = 64
	}
	generateSlots = make(chan struct{}, maxConcurrent)
	if rateLimitPerMin > 0 {
		limiter = newRateLimiter(rateLimitPerMin, time.Minute)
	}

	if logFmt != "" {
		var err error
		appLogger, err = newLogger(logFmt, logOut)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Failed to create logger: %s\n", err)
			os.Exit(1)
		}
		defer appLogger.file.Close()
		fmt.Printf("[%s] Logging to %s [%s]\n", time.Now().Format("2006-01-02 15:04:05"), appLogger.file.Name(), logFmt)
	}

	if footerPath != "" {
		data, err := os.ReadFile(footerPath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Failed to read footer: %s\n", err)
			os.Exit(1)
		}
		appFooter = string(data)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/", logMiddleware(handleIndex, "index page"))
	mux.HandleFunc("/generate", logMiddleware(handleGenerate, "generate QR code"))
	mux.Handle("/static/", http.StripPrefix("/static/", http.FileServer(http.Dir("static"))))

	// Security headers wrap the rate limiter so that even 429/404 responses carry them.
	handler := securityHeaders(rateLimit(mux))

	addr := ":" + port
	fmt.Printf("[%s] toQArt WebUI started at http://localhost%s\n", time.Now().Format("2006-01-02 15:04:05"), addr)
	fmt.Printf("[%s] toqart binary: %s\n", time.Now().Format("2006-01-02 15:04:05"), toqartBinary)
	fmt.Printf("[%s] limits: upload=%dMiB mem=%dMiB timeout=%s rate=%d/min concurrent=%d\n",
		time.Now().Format("2006-01-02 15:04:05"), maxUploadBytes>>20, memLimitMB, generateTimeout, rateLimitPerMin, maxConcurrent)
	if buildTime != "" {
		fmt.Printf("[%s] build time: %s\n", time.Now().Format("2006-01-02 15:04:05"), buildTime)
	}
	if err := http.ListenAndServe(addr, handler); err != nil {
		panic(err)
	}
}

// ── Helpers ──────────────────────────────────────────────

func findToqartBinary() string {
	candidates := []string{
		"../target/debug/toqart",
		"../target/release/toqart",
		"./target/debug/toqart",
		"./target/release/toqart",
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	// fallback
	return "../target/debug/toqart"
}

func writeError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	fmt.Fprintln(w, msg)
}

// logDetail records internal details on the server side only; they are never
// echoed back to the client.
func logDetail(r *http.Request, format string, args ...any) {
	msg := truncate(fmt.Sprintf(format, args...), 2000)
	if appLogger != nil {
		appLogger.Print(r.Method, clientIP(r), msg)
		return
	}
	fmt.Fprintf(os.Stderr, "[%s] %s\n", time.Now().Format("2006-01-02 15:04:05"), msg)
}

func truncate(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max] + "...(truncated)"
}

func invertImage(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	// Check the header first: decoding a decompression bomb would exhaust memory.
	cfg, _, err := image.DecodeConfig(f)
	if err != nil {
		return err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width*cfg.Height > maxInvertPixels {
		return fmt.Errorf("image is too large to invert: %dx%d", cfg.Width, cfg.Height)
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}

	src, _, err := image.Decode(f)
	if err != nil {
		return err
	}

	b := src.Bounds()
	dst := image.NewRGBA(b)
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, b_, a := src.At(x, y).RGBA()
			dst.Set(x, y, color.RGBA{
				R: uint8(255 - r/257),
				G: uint8(255 - g/257),
				B: uint8(255 - b_/257),
				A: uint8(a / 257),
			})
		}
	}
	out, err := os.Create(path)
	if err != nil {
		return err
	}
	defer out.Close()
	return png.Encode(out, dst)
}

func scaleImage(path string, factor int) (string, error) {
	src, err := os.Open(path)
	if err != nil {
		return "", err
	}
	img, err := png.Decode(src)
	src.Close()
	if err != nil {
		return "", err
	}

	b := img.Bounds()
	w, h := b.Dx()*factor, b.Dy()*factor
	dst := image.NewRGBA(image.Rect(0, 0, w, h))

	for y := 0; y < h; y++ {
		sy := y / factor
		for x := 0; x < w; x++ {
			dst.Set(x, y, img.At(x/factor, sy))
		}
	}

	scaled, err := os.Create(path + ".scaled")
	if err != nil {
		return "", err
	}
	defer scaled.Close()
	return scaled.Name(), png.Encode(scaled, dst)
}

func findFirstPNG(dir string) (string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", err
	}
	var best string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".png") {
			if best == "" || e.Name() > best {
				best = e.Name()
			}
		}
	}
	if best == "" {
		return "", fmt.Errorf("no PNG found in %s", dir)
	}
	return filepath.Join(dir, best), nil
}

func oddVersion(v int) int {
	if v > 0 && v%2 == 0 {
		return v + 1
	}
	return v
}

func boolFlag(s string) string {
	if s == "true" {
		return "1"
	}
	return "0"
}

// ── Security headers ─────────────────────────────────────

type nonceContextKey struct{}

func newNonce() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return ""
	}
	// URL-safe alphabet: html/template escapes '+' inside attribute values.
	return base64.RawURLEncoding.EncodeToString(buf)
}

func nonceFrom(r *http.Request) string {
	if v, ok := r.Context().Value(nonceContextKey{}).(string); ok {
		return v
	}
	return ""
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nonce := newNonce()
		w.Header().Set("Content-Security-Policy", fmt.Sprintf(
			"default-src 'none'; script-src 'self' 'nonce-%s'; style-src 'self' 'unsafe-inline'; "+
				"img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; "+
				"base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
			nonce))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()")
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), nonceContextKey{}, nonce)))
	})
}

// ── Rate limiting ────────────────────────────────────────

type rateLimiter struct {
	mu      sync.Mutex
	limit   int
	window  time.Duration
	counts  map[string]int
	resetAt time.Time
}

func newRateLimiter(limit int, window time.Duration) *rateLimiter {
	return &rateLimiter{
		limit:   limit,
		window:  window,
		counts:  make(map[string]int),
		resetAt: time.Now().Add(window),
	}
}

func (l *rateLimiter) allow(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.After(l.resetAt) {
		l.counts = make(map[string]int)
		l.resetAt = now.Add(l.window)
	}
	if l.counts[key] >= l.limit {
		return false, time.Until(l.resetAt)
	}
	l.counts[key]++
	return true, 0
}

func rateLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if limiter != nil {
			if ok, retry := limiter.allow(clientIP(r)); !ok {
				seconds := int(retry.Seconds()) + 1
				if seconds < 1 {
					seconds = 1
				}
				w.Header().Set("Retry-After", strconv.Itoa(seconds))
				writeError(w, http.StatusTooManyRequests, "Too many requests, please try again later")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// ── Logger ──────────────────────────────────────────────

type Logger struct {
	mu     sync.Mutex
	format string
	file   *os.File
	w      io.Writer
}

func newLogger(format, outPath string) (*Logger, error) {
	if outPath == "" {
		now := time.Now()
		filename := fmt.Sprintf("%s.log", now.Format("20060102_150405"))
		outPath = filepath.Join("log", filename)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return nil, err
	}
	return &Logger{
		format: format,
		file:   f,
		w:      io.MultiWriter(os.Stdout, f),
	}, nil
}

func (l *Logger) Print(method, ip, action string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now().Format("2006-01-02 15:04:05")
	switch l.format {
	case "json":
		data, _ := json.Marshal(map[string]string{
			"time":   now,
			"method": method,
			"ip":     ip,
			"action": action,
		})
		fmt.Fprintln(l.w, string(data))
	default:
		fmt.Fprintf(l.w, "[%s] %s | %s | %s\n", now, method, ip, action)
	}
}

// clientIP only trusts proxy headers when the connection itself comes from the
// loopback interface, so a directly reachable port cannot spoof its address.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		if v := strings.TrimSpace(r.Header.Get("X-Real-IP")); v != "" {
			return v
		}
		if v := r.Header.Get("X-Forwarded-For"); v != "" {
			if i := strings.IndexByte(v, ','); i >= 0 {
				return strings.TrimSpace(v[:i])
			}
			return strings.TrimSpace(v)
		}
	}
	return host
}

func logMiddleware(next http.HandlerFunc, action string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if appLogger != nil {
			appLogger.Print(r.Method, clientIP(r), action)
		}
		next(w, r)
	}
}

// ── Handlers ─────────────────────────────────────────────

type indexData struct {
	Nonce     string
	BuildTime string
}

// displayBuildTime turns the ldflags timestamp into a compact, readable form for
// the page footer. Unexpected formats are passed through unchanged.
func displayBuildTime() string {
	if buildTime == "" {
		return ""
	}
	if t, err := time.Parse("20060102_150405", buildTime); err == nil {
		return t.Format("2006-01-02 15:04")
	}
	return buildTime
}

func handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}

	tmpl, err := template.ParseFiles("templates/index.html")
	if err != nil {
		logDetail(r, "index template error: %s", err)
		writeError(w, http.StatusInternalServerError, "Server error")
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	data := indexData{Nonce: nonceFrom(r), BuildTime: displayBuildTime()}

	if appFooter == "" {
		if err := tmpl.Execute(w, data); err != nil {
			logDetail(r, "index render error: %s", err)
		}
		return
	}
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, data); err != nil {
		logDetail(r, "index render error: %s", err)
		writeError(w, http.StatusInternalServerError, "Server error")
		return
	}
	body := strings.Replace(buf.String(), "</body>", appFooter+"</body>", 1)
	w.Write([]byte(body))
}

// allowedExtensions maps a client supplied extension onto a fixed, small set of
// demuxer hints. An arbitrary extension would let an attacker aim FFmpeg at any
// demuxer/decoder combination it ships.
var allowedExtensions = map[string]string{
	".png": ".png", ".jpg": ".jpg", ".jpeg": ".jpg", ".jpe": ".jpg",
	".gif": ".gif", ".bmp": ".bmp", ".webp": ".webp", ".tif": ".tif", ".tiff": ".tif",
	".heic": ".heic", ".heif": ".heif", ".avif": ".avif",
	".mp4": ".mp4", ".m4v": ".mp4", ".mov": ".mov", ".mkv": ".mkv", ".webm": ".webm",
	".avi": ".avi", ".mpg": ".mpg", ".mpeg": ".mpg",
}

func safeExtension(filename string) string {
	if mapped, ok := allowedExtensions[strings.ToLower(filepath.Ext(filename))]; ok {
		return mapped
	}
	return ".png"
}

type generateParams struct {
	Content        string
	Version        int
	Threshold      int
	XAspect        int
	YAspect        int
	PadL           int
	PadR           int
	Scale          int
	TintBrightness int
	ColorThreshold int
	UsePattern     bool
	UseColor       bool
	UseColorTint   bool
	Invert         bool
}

// intParam reads an optional integer form field and enforces [min, max].
// A missing field yields def.
func intParam(r *http.Request, name string, def, min, max int) (int, error) {
	raw := strings.TrimSpace(r.FormValue(name))
	if raw == "" {
		return def, nil
	}
	value, err := strconv.Atoi(raw)
	if err != nil {
		return 0, fmt.Errorf("Invalid %s", name)
	}
	if value < min || value > max {
		return 0, fmt.Errorf("%s must be between %d and %d", name, min, max)
	}
	return value, nil
}

func parseParams(r *http.Request) (generateParams, error) {
	var p generateParams

	p.Content = r.FormValue("content")
	if p.Content == "" {
		p.Content = "Attention Is All You Need."
	}
	if len(p.Content) > maxContentBytes {
		return p, fmt.Errorf("content must not exceed %d bytes", maxContentBytes)
	}

	version, err := intParam(r, "qr_version", 0, 1, 40)
	if err != nil {
		return p, err
	}
	p.Version = oddVersion(version)
	if p.Version > maxQRVersion {
		return p, fmt.Errorf("qr_version must be between 1 and %d", maxQRVersion)
	}

	if p.Threshold, err = intParam(r, "threshold", 0, 0, 255); err != nil {
		return p, err
	}
	if p.XAspect, err = intParam(r, "x_aspect", 0, 1, maxAspect); err != nil {
		return p, err
	}
	if p.YAspect, err = intParam(r, "y_aspect", 0, 1, maxAspect); err != nil {
		return p, err
	}
	if p.PadL, err = intParam(r, "pad_l", 0, 0, maxPadding); err != nil {
		return p, err
	}
	if p.PadR, err = intParam(r, "pad_r", 0, 0, maxPadding); err != nil {
		return p, err
	}
	if p.Scale, err = intParam(r, "scale", 1, 1, maxScale); err != nil {
		return p, err
	}
	if p.TintBrightness, err = intParam(r, "tint_brightness", 64, 0, 255); err != nil {
		return p, err
	}
	if p.ColorThreshold, err = intParam(r, "color_threshold", 0, 0, 255); err != nil {
		return p, err
	}

	p.UsePattern = r.FormValue("use_pattern") == "true"
	switch r.FormValue("mode") {
	case "color":
		p.UseColor = true
	case "tint":
		p.UseColorTint = true
	case "invert":
		p.Invert = true
	}
	return p, nil
}

// runToqart executes the encoder with a wall clock timeout and an address space
// limit so that a single request cannot exhaust the host.
func runToqart(ctx context.Context, args []string) ([]byte, error) {
	if memLimitMB > 0 {
		// ulimit -v is applied in the shell, then exec replaces it, so the PID
		// that is killed on timeout is the encoder itself.
		shellArgs := append([]string{
			"-c", "ulimit -v \"$1\" || exit 1; shift; exec \"$@\"",
			"toqart", strconv.Itoa(memLimitMB * 1024), toqartBinary,
		}, args...)
		return exec.CommandContext(ctx, "/bin/sh", shellArgs...).CombinedOutput()
	}
	return exec.CommandContext(ctx, toqartBinary, args...).CombinedOutput()
}

// extractRustError pulls the sanitized message of the last [ERROR] line emitted
// by src/main.rs and removes the temporary upload path from it.
func extractRustError(output []byte, tmpDir string) string {
	message := ""
	for _, line := range strings.Split(string(output), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[ERROR] ") {
			message = strings.TrimPrefix(line, "[ERROR] ")
		}
	}
	if message == "" {
		message = "Invalid input"
	}
	if tmpDir != "" {
		message = strings.ReplaceAll(message, tmpDir, "[upload]")
	}
	return truncate(message, 300)
}

func handleGenerate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}

	// Bound the request body before anything is buffered or written to disk.
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes)
	if err := r.ParseMultipartForm(multipartMemory); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge,
				fmt.Sprintf("Upload too large (max %d MiB)", maxUploadBytes>>20))
			return
		}
		writeError(w, http.StatusBadRequest, "Malformed upload")
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}

	// ── Validate parameters before any expensive work ──
	params, err := parseParams(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	file, header, err := r.FormFile("image")
	if err != nil {
		writeError(w, http.StatusBadRequest, "Please select an image")
		return
	}
	defer file.Close()

	// ── Concurrency guard ──
	select {
	case generateSlots <- struct{}{}:
		defer func() { <-generateSlots }()
	default:
		w.Header().Set("Retry-After", "5")
		writeError(w, http.StatusServiceUnavailable, "Server is busy, please try again later")
		return
	}

	tmpDir, err := os.MkdirTemp("", "toqart-upload-*")
	if err != nil {
		logDetail(r, "temp dir error: %s", err)
		writeError(w, http.StatusInternalServerError, "Server error")
		return
	}
	defer os.RemoveAll(tmpDir)

	// Never trust the client extension: map it onto an allow list.
	inputPath := filepath.Join(tmpDir, "input"+safeExtension(header.Filename))
	dst, err := os.Create(inputPath)
	if err != nil {
		logDetail(r, "failed to create upload file: %s", err)
		writeError(w, http.StatusInternalServerError, "Server error")
		return
	}
	if _, err := io.Copy(dst, file); err != nil {
		dst.Close()
		logDetail(r, "failed to store upload: %s", err)
		writeError(w, http.StatusInternalServerError, "Server error")
		return
	}
	if err := dst.Close(); err != nil {
		logDetail(r, "failed to store upload: %s", err)
		writeError(w, http.StatusInternalServerError, "Server error")
		return
	}

	// ── Image pre-process ──
	if params.Invert {
		if err := invertImage(inputPath); err != nil {
			logDetail(r, "image invert failed: %s", err)
			writeError(w, http.StatusBadRequest, "Image invert failed")
			return
		}
	}

	// ── Build & run toqart ──
	outDir := filepath.Join(tmpDir, "output")
	args := []string{
		"--content", params.Content,
		"--output-path", outDir,
	}
	if params.UsePattern {
		args = append(args, "--use-pattern", "true")
	}
	if params.UseColor {
		args = append(args,
			"--color", "true",
			"--color-threshold", strconv.Itoa(params.ColorThreshold),
		)
	}
	if params.UseColorTint {
		args = append(args,
			"--color-tint", "true",
			"--tint-brightness", strconv.Itoa(params.TintBrightness),
		)
	}
	if params.Version > 0 {
		args = append(args, "--qr-version", strconv.Itoa(params.Version))
	}
	args = append(args, "--threshold", strconv.Itoa(params.Threshold))
	if params.XAspect > 0 {
		args = append(args, "--x-aspect", strconv.Itoa(params.XAspect))
	}
	if params.YAspect > 0 {
		args = append(args, "--y-aspect", strconv.Itoa(params.YAspect))
	}
	args = append(args, "--pad-l", strconv.Itoa(params.PadL))
	args = append(args, "--pad-r", strconv.Itoa(params.PadR))
	args = append(args, inputPath)

	// A timeout of 0 disables the deadline instead of expiring immediately.
	ctx := r.Context()
	var cancel context.CancelFunc
	if generateTimeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, generateTimeout)
	} else {
		ctx, cancel = context.WithCancel(ctx)
	}
	defer cancel()

	output, runErr := runToqart(ctx, args)
	if runErr != nil {
		var exitErr *exec.ExitError
		exitCode := -1
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		}
		switch {
		case ctx.Err() == context.DeadlineExceeded:
			logDetail(r, "toqart timed out after %s", generateTimeout)
			writeError(w, http.StatusGatewayTimeout, "QR generation timed out, please try a smaller input")
		case exitCode == toqartInvalidInputExitCode:
			logDetail(r, "toqart rejected input: %s", truncate(string(output), 2000))
			writeError(w, http.StatusBadRequest, extractRustError(output, tmpDir))
		default:
			logDetail(r, "toqart failed (exit=%d): %s", exitCode, truncate(string(output), 2000))
			writeError(w, http.StatusInternalServerError, "QR generation failed")
		}
		return
	}

	resultFile, err := findFirstPNG(outDir)
	if err != nil {
		logDetail(r, "no QR image produced: %s (output: %s)", err, truncate(string(output), 1000))
		writeError(w, http.StatusInternalServerError, "QR generation failed")
		return
	}

	// ── Post-process: scale ──
	if params.Scale > 1 {
		resultFile, err = scaleImage(resultFile, params.Scale)
		if err != nil {
			logDetail(r, "image scale failed: %s", err)
			writeError(w, http.StatusInternalServerError, "Image scale failed")
			return
		}
	}

	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")

	now := time.Now()
	flag := 0
	var val int
	if params.Invert {
		flag = 4
	} else if params.UseColor {
		flag = 2
		val = params.ColorThreshold
	} else if params.UseColorTint {
		flag = 1
		val = params.TintBrightness
	}
	fname := fmt.Sprintf("toqart_%02d%02d_%02d%02d%02d_%02d_%04d_%d%s_%04d.png",
		now.Month(), now.Day(), now.Hour(), now.Minute(), now.Second(),
		params.Version, params.Threshold, flag, boolFlag(r.FormValue("use_pattern")), val,
	)
	w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename=\"%s\"", fname))
	http.ServeFile(w, r, resultFile)
}

// ── Util ─────────────────────────────────────────────────

func atoi(s string) int {
	v, _ := strconv.Atoi(s)
	return v
}
