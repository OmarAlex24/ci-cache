// ci-cache-go is a zero-dependency GOCACHEPROG client for the ci-cache Worker.
package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var version = "1.3.1"

const (
	defaultMaxRemoteBytes = 100 * 1024 * 1024
	requestTimeout        = 30 * time.Second
	defaultCloseTimeout   = 45 * time.Second
	getRetryBackoff       = 100 * time.Millisecond
	putRetryBackoff       = 150 * time.Millisecond
	breakerFailureLimit   = 10
	gzipMinBytes          = 512
	gzipMemoryMaxBytes    = 4 * 1024 * 1024
	smallPutMaxBytes      = 64 * 1024
)

type cacheRequest struct {
	ID       int64
	Command  string
	ActionID []byte `json:",omitempty"`
	OutputID []byte `json:",omitempty"`
	ObjectID []byte `json:",omitempty"`
	BodySize int64  `json:",omitempty"`
}

type cacheResponse struct {
	ID            int64      `json:"ID"`
	Err           string     `json:",omitempty"`
	KnownCommands []string   `json:",omitempty"`
	Miss          bool       `json:",omitempty"`
	OutputID      []byte     `json:",omitempty"`
	Size          int64      `json:",omitempty"`
	Time          *time.Time `json:",omitempty"`
	DiskPath      string     `json:",omitempty"`
}

type indexEntry struct {
	OutputID string `json:"outputID"`
	Size     int64  `json:"size"`
	TimeNS   int64  `json:"time-ns"`
}

type cacheStats struct {
	localHits           atomic.Int64
	remoteHits          atomic.Int64
	misses              atomic.Int64
	writes              atomic.Int64
	writeSkippedLarge   atomic.Int64
	bytesRead           atomic.Int64
	bytesWritten        atomic.Int64
	remoteErrors        atomic.Int64
	remoteReadMS        atomic.Int64
	remoteWrites        atomic.Int64
	remoteWritesDropped atomic.Int64
	bytesReadWire       atomic.Int64
	bytesWrittenWire    atomic.Int64
}

type statsJSON struct {
	LocalHits           int64 `json:"local_hits"`
	RemoteHits          int64 `json:"remote_hits"`
	Misses              int64 `json:"misses"`
	Writes              int64 `json:"writes"`
	WriteSkippedLarge   int64 `json:"write_skipped_large"`
	BytesRead           int64 `json:"bytes_read"`
	BytesWritten        int64 `json:"bytes_written"`
	RemoteErrors        int64 `json:"remote_errors"`
	RemoteReadMS        int64 `json:"remote_read_ms"`
	RemoteWrites        int64 `json:"remote_writes"`
	RemoteWritesDropped int64 `json:"remote_writes_dropped"`
	BytesReadWire       int64 `json:"bytes_read_wire"`
	BytesWrittenWire    int64 `json:"bytes_written_wire"`
}

type config struct {
	remoteURL    string
	token        string
	l1Dir        string
	statsDir     string
	readOnly     bool
	maxRemote    int64
	closeTimeout time.Duration
}

func getenvBool(name string) bool {
	switch strings.ToLower(os.Getenv(name)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func loadConfig() config {
	l1 := os.Getenv("CI_CACHE_GO_DIR")
	if l1 == "" {
		base := os.Getenv("XDG_CACHE_HOME")
		if base == "" {
			if home, err := os.UserHomeDir(); err == nil {
				base = filepath.Join(home, ".cache")
			}
		}
		l1 = filepath.Join(base, "ci-cache-go")
	}
	maxBytes := int64(defaultMaxRemoteBytes)
	if raw := os.Getenv("CI_CACHE_GO_MAX_BYTES"); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n >= 0 {
			maxBytes = n
		}
	}
	closeTimeout := defaultCloseTimeout
	if raw := os.Getenv("CI_CACHE_GO_CLOSE_TIMEOUT"); raw != "" {
		if d, err := time.ParseDuration(raw); err == nil && d >= 0 {
			closeTimeout = d
		} else if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n >= 0 {
			closeTimeout = time.Duration(n) * time.Second
		}
	}
	return config{
		remoteURL:    strings.TrimRight(os.Getenv("CI_CACHE_GO_URL"), "/"),
		token:        os.Getenv("CI_CACHE_GO_TOKEN"),
		l1Dir:        l1,
		statsDir:     os.Getenv("CI_CACHE_GO_STATS_DIR"),
		readOnly:     getenvBool("CI_CACHE_GO_READONLY"),
		maxRemote:    maxBytes,
		closeTimeout: closeTimeout,
	}
}

// protocolInput keeps json.Decoder's internal buffering coherent while still
// letting a put body stream without first materializing its base64 string.
// It preserves a single fixed bufio.Reader (never nesting MultiReader/bufio.Reader).
type protocolInput struct {
	reader  *bufio.Reader
	pending []byte
	dec     *json.Decoder
}

func newProtocolInput(r io.Reader) *protocolInput {
	p := &protocolInput{reader: bufio.NewReaderSize(r, 64*1024)}
	p.dec = json.NewDecoder(p)
	return p
}

// Read serves reclaimed json.Decoder buffered bytes first, then reads directly
// from the single underlying bufio.Reader.
func (p *protocolInput) Read(out []byte) (int, error) {
	if len(p.pending) > 0 {
		n := copy(out, p.pending)
		p.pending = p.pending[n:]
		if len(p.pending) == 0 {
			p.pending = nil
		}
		return n, nil
	}
	return p.reader.Read(out)
}

func (p *protocolInput) peekSlice() ([]byte, error) {
	if len(p.pending) > 0 {
		return p.pending, nil
	}
	if p.reader.Buffered() == 0 {
		if _, err := p.reader.Peek(1); err != nil && p.reader.Buffered() == 0 {
			return nil, err
		}
	}
	return p.reader.Peek(p.reader.Buffered())
}

func (p *protocolInput) discard(n int) {
	if n <= 0 {
		return
	}
	if len(p.pending) > 0 {
		p.pending = p.pending[n:]
		if len(p.pending) == 0 {
			p.pending = nil
		}
		return
	}
	_, _ = p.reader.Discard(n)
}

func (p *protocolInput) readByte() (byte, error) {
	if len(p.pending) > 0 {
		c := p.pending[0]
		p.pending = p.pending[1:]
		if len(p.pending) == 0 {
			p.pending = nil
		}
		return c, nil
	}
	return p.reader.ReadByte()
}

func (p *protocolInput) decode(v any) error {
	return p.dec.Decode(v)
}

func (p *protocolInput) decodeBody(w io.Writer) (int64, error) {
	buffered, err := io.ReadAll(p.dec.Buffered())
	if err != nil {
		return 0, err
	}
	if len(buffered) > 0 {
		if len(p.pending) > 0 {
			p.pending = append(buffered, p.pending...)
		} else {
			p.pending = buffered
		}
	}
	n, err := copyBase64JSONString(p, w)
	p.dec = json.NewDecoder(p)
	return n, err
}

type base64StringReader struct {
	in   *protocolInput
	done bool
}

func (b *base64StringReader) Read(out []byte) (int, error) {
	if b.done {
		return 0, io.EOF
	}
	if len(out) == 0 {
		return 0, nil
	}
	total := 0
	for total < len(out) {
		buf, err := b.in.peekSlice()
		if len(buf) == 0 {
			if err == io.EOF {
				return total, io.ErrUnexpectedEOF
			}
			return total, err
		}
		avail := len(out) - total
		if len(buf) > avail {
			buf = buf[:avail]
		}
		quoteIdx := bytes.IndexByte(buf, '"')
		slashIdx := bytes.IndexByte(buf, '\\')
		stop := -1
		if quoteIdx >= 0 && (slashIdx < 0 || quoteIdx < slashIdx) {
			stop = quoteIdx
		} else if slashIdx >= 0 {
			stop = slashIdx
		}
		if stop < 0 {
			n := copy(out[total:], buf)
			b.in.discard(n)
			total += n
			continue
		}
		if stop > 0 {
			n := copy(out[total:], buf[:stop])
			b.in.discard(n)
			total += n
		}
		if stop == quoteIdx {
			b.in.discard(1)
			b.done = true
			return total, io.EOF
		}
		b.in.discard(1)
		esc, escErr := b.in.readByte()
		if escErr != nil {
			return total, io.ErrUnexpectedEOF
		}
		// Go never needs escapes in standard base64. Accept escaped slash only;
		// anything else is malformed input rather than a cache miss-worthy body.
		if esc != '/' {
			return total, fmt.Errorf("unsupported escape in base64 body")
		}
		out[total] = '/'
		total++
	}
	return total, nil
}

func skipWhitespace(p *protocolInput) (byte, error) {
	for {
		c, err := p.readByte()
		if err != nil {
			return 0, err
		}
		switch c {
		case ' ', '\t', '\r', '\n':
			continue
		default:
			return c, nil
		}
	}
}

func copyBase64JSONString(p *protocolInput, w io.Writer) (int64, error) {
	c, err := skipWhitespace(p)
	if err != nil {
		return 0, err
	}
	if c != '"' {
		return 0, errors.New("put body is not a JSON string")
	}
	dec := base64.NewDecoder(base64.StdEncoding, &base64StringReader{in: p})
	return io.Copy(w, dec)
}

func hexKey(id []byte) string {
	return hex.EncodeToString(id)
}

func validID(id []byte) bool {
	return len(id) == sha256.Size
}

func outputPath(l1 string, outputID []byte) string {
	oid := hexKey(outputID)
	return filepath.Join(l1, oid[:2], oid+"-d")
}

func indexPath(l1 string, actionID []byte) string {
	aid := hexKey(actionID)
	return filepath.Join(l1, "a", aid[:2], aid)
}

func mkdirFor(path string) error {
	return os.MkdirAll(filepath.Dir(path), 0o755)
}

func renameAtomic(tmp, final string) error {
	if err := mkdirFor(final); err != nil {
		return err
	}
	return os.Rename(tmp, final)
}

func writeFileAtomic(final string, data []byte, mode os.FileMode) error {
	if err := mkdirFor(final); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(final), ".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(name)
		}
	}()
	if _, err = tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	if err = os.Chmod(name, mode); err != nil {
		return err
	}
	if err = os.Rename(name, final); err != nil {
		return err
	}
	ok = true
	return nil
}

func writeIndex(l1 string, actionID []byte, entry indexEntry) error {
	data, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	return writeFileAtomic(indexPath(l1, actionID), data, 0o644)
}

func readIndex(l1 string, actionID []byte) (indexEntry, string, bool) {
	var entry indexEntry
	data, err := os.ReadFile(indexPath(l1, actionID))
	if err != nil || json.Unmarshal(data, &entry) != nil {
		return entry, "", false
	}
	outputID, err := hex.DecodeString(entry.OutputID)
	if err != nil || !validID(outputID) || entry.Size < 0 {
		return entry, "", false
	}
	path := outputPath(l1, outputID)
	st, err := os.Stat(path)
	if err != nil || st.IsDir() || st.Size() != entry.Size {
		return entry, "", false
	}
	return entry, path, true
}

func parseHex64(raw string) ([]byte, bool) {
	if len(raw) != 64 {
		return nil, false
	}
	id, err := hex.DecodeString(raw)
	return id, err == nil && validID(id)
}

type remoteClient struct {
	base        string
	token       string
	getClient   *http.Client
	putClient   *http.Client
	getDisabled atomic.Bool
	putDisabled atomic.Bool
	readOnly    atomic.Bool
	getFailures atomic.Int32
	putFailures atomic.Int32
	getSem      chan struct{}
	putSem      chan struct{}
	smallPutSem chan struct{}
	stats       *cacheStats
	maxRemote   int64
	initialRO   bool
}

func newHTTPClient(maxConns int) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		ForceAttemptHTTP2:     false,
		TLSNextProto:          make(map[string]func(authority string, c *tls.Conn) http.RoundTripper),
		MaxConnsPerHost:       maxConns,
		MaxIdleConnsPerHost:   maxConns,
		MaxIdleConns:          maxConns * 2,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
		DisableCompression:    true,
		DialContext:           dialer.DialContext,
	}
	return &http.Client{Transport: transport}
}

func newRemoteClient(cfg config, stats *cacheStats) *remoteClient {
	r := &remoteClient{
		base:        cfg.remoteURL,
		token:       cfg.token,
		getClient:   newHTTPClient(48),
		putClient:   newHTTPClient(40),
		getSem:      make(chan struct{}, 48),
		putSem:      make(chan struct{}, 24),
		smallPutSem: make(chan struct{}, 16),
		stats:       stats,
		maxRemote:   cfg.maxRemote,
		initialRO:   cfg.readOnly,
	}
	if cfg.readOnly {
		r.readOnly.Store(true)
	}
	return r
}

func (r *remoteClient) configured() bool {
	return r != nil && r.base != "" && r.token != ""
}

func (r *remoteClient) getEnabled() bool {
	return r.configured() && !r.getDisabled.Load()
}

func (r *remoteClient) putEnabled() bool {
	return r.configured() && !r.putDisabled.Load()
}

func (r *remoteClient) noteGetSuccess() {
	r.getFailures.Store(0)
}

func (r *remoteClient) notePutSuccess() {
	r.putFailures.Store(0)
}

func (r *remoteClient) noteGetFailure() {
	if r.getFailures.Add(1) >= breakerFailureLimit {
		r.getDisabled.Store(true)
	}
}

func (r *remoteClient) notePutFailure() {
	if r.putFailures.Add(1) >= breakerFailureLimit {
		r.putDisabled.Store(true)
	}
}

func (r *remoteClient) noteAuthOrThrottle() {
	r.getDisabled.Store(true)
	r.putDisabled.Store(true)
}

func (r *remoteClient) noteGetStatus(status int) {
	switch {
	case status == http.StatusUnauthorized || status == http.StatusTooManyRequests:
		r.noteAuthOrThrottle()
	case status == http.StatusForbidden:
		r.readOnly.Store(true)
		r.noteGetFailure()
	default:
		r.noteGetFailure()
	}
}

func (r *remoteClient) notePutStatus(status int) {
	switch {
	case status == http.StatusUnauthorized || status == http.StatusTooManyRequests:
		r.noteAuthOrThrottle()
	case status == http.StatusForbidden:
		r.readOnly.Store(true)
		r.notePutFailure()
	default:
		r.notePutFailure()
	}
}

func (r *remoteClient) request(ctx context.Context, method, path string, body io.Reader, size int64, outputID []byte, timeNS int64, encoding string) (*http.Response, error) {
	if method == http.MethodPut && size == 0 {
		body = http.NoBody
	}
	req, err := http.NewRequestWithContext(ctx, method, r.base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+r.token)
	if method == http.MethodGet {
		req.Header.Set("x-go-accept-encoding", "gzip")
	}
	if method == http.MethodPut {
		req.ContentLength = size
		req.Header.Set("x-go-output-id", hexKey(outputID))
		req.Header.Set("x-go-time-ns", strconv.FormatInt(timeNS, 10))
		req.Header.Set("Content-Type", "application/octet-stream")
		if encoding != "" {
			req.Header.Set("x-go-encoding", encoding)
		}
	}
	if method == http.MethodPut {
		return r.putClient.Do(req)
	}
	return r.getClient.Do(req)
}

func drainResponse(resp *http.Response) {
	if resp == nil || resp.Body == nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	_ = resp.Body.Close()
}

func waitRetryBackoff(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

func createTempInL1(l1 string) (*os.File, error) {
	dir := filepath.Join(l1, ".tmp")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	return os.CreateTemp(dir, "body-*")
}

func installOutput(l1, tmp string, outputID []byte) (string, error) {
	final := outputPath(l1, outputID)
	if err := renameAtomic(tmp, final); err != nil {
		return "", err
	}
	return final, nil
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

var gzipWriterPool = sync.Pool{New: func() any {
	writer, err := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
	if err != nil {
		panic(err)
	}
	return writer
}}

var gzipReaderPool = sync.Pool{New: func() any { return &gzip.Reader{} }}

type uploadPayload struct {
	size     int64
	encoding string
	open     func() (io.ReadCloser, error)
	cleanup  func()
}

func firstError(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func rawUploadPayload(path string, size int64) uploadPayload {
	if size == 0 {
		return uploadPayload{
			size:    0,
			open:    func() (io.ReadCloser, error) { return http.NoBody, nil },
			cleanup: func() {},
		}
	}
	return uploadPayload{
		size: size,
		open: func() (io.ReadCloser, error) { return os.Open(path) },
		cleanup: func() {
		},
	}
}

func prepareUploadPayload(l1, path string, size int64) (uploadPayload, error) {
	raw := rawUploadPayload(path, size)
	if size < gzipMinBytes {
		return raw, nil
	}
	source, err := os.Open(path)
	if err != nil {
		return uploadPayload{}, err
	}

	var memory *bytes.Buffer
	var tmp *os.File
	var destination io.Writer
	if size <= gzipMemoryMaxBytes {
		memory = &bytes.Buffer{}
		memory.Grow(int(size))
		destination = memory
	} else {
		tmp, err = createTempInL1(l1)
		if err != nil {
			_ = source.Close()
			return uploadPayload{}, err
		}
		destination = tmp
	}

	counter := &countingWriter{w: destination}
	writer := gzipWriterPool.Get().(*gzip.Writer)
	writer.Reset(counter)
	_, copyErr := io.Copy(writer, source)
	gzipCloseErr := writer.Close()
	writer.Reset(io.Discard)
	gzipWriterPool.Put(writer)
	sourceCloseErr := source.Close()
	var tmpCloseErr error
	if tmp != nil {
		tmpCloseErr = tmp.Close()
	}
	if err := firstError(copyErr, gzipCloseErr, sourceCloseErr, tmpCloseErr); err != nil {
		if tmp != nil {
			_ = os.Remove(tmp.Name())
		}
		return uploadPayload{}, err
	}
	compressedSize := counter.n
	if compressedSize >= size {
		if tmp != nil {
			_ = os.Remove(tmp.Name())
		}
		return raw, nil
	}

	if memory != nil {
		compressed := memory.Bytes()
		return uploadPayload{
			size:     compressedSize,
			encoding: "gzip",
			open: func() (io.ReadCloser, error) {
				return io.NopCloser(bytes.NewReader(compressed)), nil
			},
			cleanup: func() {
			},
		}, nil
	}
	tmpName := tmp.Name()
	return uploadPayload{
		size:     compressedSize,
		encoding: "gzip",
		open:     func() (io.ReadCloser, error) { return os.Open(tmpName) },
		cleanup:  func() { _ = os.Remove(tmpName) },
	}, nil
}

func (r *remoteClient) getWithRetry(ctx context.Context, path string) (*http.Response, error) {
	for attempt := 0; attempt < 2; attempt++ {
		if attempt == 1 && !waitRetryBackoff(ctx, getRetryBackoff) {
			return nil, ctx.Err()
		}
		resp, err := r.request(ctx, http.MethodGet, path, nil, 0, nil, 0, "")
		retryable := err != nil || (resp != nil && resp.StatusCode >= 500)
		if !retryable || attempt == 1 {
			return resp, err
		}
		drainResponse(resp)
	}
	return nil, errors.New("unreachable retry state")
}

func (r *remoteClient) get(l1 string, actionID []byte) (indexEntry, string, bool) {
	if !r.getEnabled() {
		return indexEntry{}, "", false
	}
	r.getSem <- struct{}{}
	defer func() { <-r.getSem }()
	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	resp, err := r.getWithRetry(ctx, "/v1/go/"+hexKey(actionID))
	if err != nil {
		r.stats.remoteErrors.Add(1)
		r.noteGetFailure()
		return indexEntry{}, "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		drainResponse(resp)
		r.noteGetSuccess()
		return indexEntry{}, "", false
	}
	if resp.StatusCode != http.StatusOK {
		r.stats.remoteErrors.Add(1)
		r.noteGetStatus(resp.StatusCode)
		drainResponse(resp)
		return indexEntry{}, "", false
	}
	encoding := resp.Header.Get("x-go-encoding")
	if encoding != "" && encoding != "gzip" {
		r.stats.remoteErrors.Add(1)
		return indexEntry{}, "", false
	}
	outputID, ok := parseHex64(resp.Header.Get("x-go-output-id"))
	if !ok {
		r.stats.remoteErrors.Add(1)
		return indexEntry{}, "", false
	}
	timeNS := time.Now().UnixNano()
	if raw := resp.Header.Get("x-go-time-ns"); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil {
			timeNS = n
		}
	}

	wire := &countingReader{r: resp.Body}
	var source io.Reader = wire
	var gzipReader *gzip.Reader
	if encoding == "gzip" {
		gzipReader = gzipReaderPool.Get().(*gzip.Reader)
		if err := gzipReader.Reset(wire); err != nil {
			gzipReaderPool.Put(gzipReader)
			r.stats.remoteErrors.Add(1)
			return indexEntry{}, "", false
		}
		source = gzipReader
	}

	tmp, err := createTempInL1(l1)
	if err != nil {
		if gzipReader != nil {
			_ = gzipReader.Close()
			gzipReaderPool.Put(gzipReader)
		}
		r.stats.remoteErrors.Add(1)
		return indexEntry{}, "", false
	}
	tmpName := tmp.Name()
	remove := true
	defer func() {
		if remove {
			_ = os.Remove(tmpName)
		}
	}()
	hash := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(tmp, hash), source)
	var gzipCloseErr error
	if gzipReader != nil {
		gzipCloseErr = gzipReader.Close()
		gzipReaderPool.Put(gzipReader)
	}
	closeErr := tmp.Close()
	if copyErr != nil || closeErr != nil || gzipCloseErr != nil {
		r.stats.remoteErrors.Add(1)
		return indexEntry{}, "", false
	}
	var sum [sha256.Size]byte
	copy(sum[:], hash.Sum(nil))
	if sum != [sha256.Size]byte(outputID) {
		r.stats.remoteErrors.Add(1)
		return indexEntry{}, "", false
	}
	path, err := installOutput(l1, tmpName, outputID)
	if err != nil {
		r.stats.remoteErrors.Add(1)
		return indexEntry{}, "", false
	}
	remove = false
	entry := indexEntry{OutputID: hexKey(outputID), Size: n, TimeNS: timeNS}
	if err := writeIndex(l1, actionID, entry); err != nil {
		return indexEntry{}, "", false
	}
	r.noteGetSuccess()
	r.stats.remoteHits.Add(1)
	r.stats.bytesRead.Add(n)
	r.stats.bytesReadWire.Add(wire.n)
	r.stats.remoteReadMS.Add(time.Since(start).Milliseconds())
	return entry, path, true
}

func (r *remoteClient) sendPutWithRetry(ctx context.Context, path string, payload uploadPayload, outputID []byte, timeNS int64) (bool, int64) {
	for attempt := 0; attempt < 2; attempt++ {
		if attempt == 1 && !waitRetryBackoff(ctx, putRetryBackoff) {
			r.stats.remoteErrors.Add(1)
			r.notePutFailure()
			return false, 0
		}
		body, err := payload.open()
		if err != nil {
			r.stats.remoteErrors.Add(1)
			return false, 0
		}
		resp, err := r.request(ctx, http.MethodPut, path, body, payload.size, outputID, timeNS, payload.encoding)
		if err != nil {
			_ = body.Close()
			if attempt == 0 {
				continue
			}
			r.stats.remoteErrors.Add(1)
			r.notePutFailure()
			return false, 0
		}
		status := resp.StatusCode
		drainResponse(resp)
		if status >= 200 && status < 300 {
			r.notePutSuccess()
			return true, payload.size
		}
		if status >= 500 && attempt == 0 {
			continue
		}
		r.stats.remoteErrors.Add(1)
		r.notePutStatus(status)
		return false, 0
	}
	return false, 0
}

func (r *remoteClient) put(l1, path string, actionID, outputID []byte, size int64, timeNS int64) (bool, int64) {
	if !r.putEnabled() || r.readOnly.Load() || size > r.maxRemote {
		return false, 0
	}
	sem := r.putSem
	if size <= smallPutMaxBytes {
		sem = r.smallPutSem
	}
	sem <- struct{}{}
	defer func() { <-sem }()
	if !r.putEnabled() || r.readOnly.Load() {
		return false, 0
	}
	payload, err := prepareUploadPayload(l1, path, size)
	if err != nil {
		r.stats.remoteErrors.Add(1)
		return false, 0
	}
	defer payload.cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	return r.sendPutWithRetry(ctx, "/v1/go/"+hexKey(actionID), payload, outputID, timeNS)
}

type uploadTask struct {
	settled atomic.Bool
}

type cacheServer struct {
	cfg            config
	l1             string
	remote         *remoteClient
	stats          *cacheStats
	outMu          sync.Mutex
	enc            *json.Encoder
	requests       sync.WaitGroup
	uploads        sync.WaitGroup
	uploadsMu      sync.Mutex
	pendingUploads map[*uploadTask]struct{}
	closeOnce      sync.Once
}

func newCacheServer(stdout io.Writer, cfg config) *cacheServer {
	stats := &cacheStats{}
	return &cacheServer{
		cfg:            cfg,
		l1:             cfg.l1Dir,
		remote:         newRemoteClient(cfg, stats),
		stats:          stats,
		enc:            json.NewEncoder(stdout),
		pendingUploads: make(map[*uploadTask]struct{}),
	}
}

func (s *cacheServer) respond(resp cacheResponse) error {
	s.outMu.Lock()
	defer s.outMu.Unlock()
	return s.enc.Encode(resp)
}

func timeFromNS(ns int64) time.Time {
	return time.Unix(0, ns).UTC()
}

func (s *cacheServer) handleGet(req cacheRequest) {
	defer s.requests.Done()
	if !validID(req.ActionID) {
		_ = s.respond(cacheResponse{ID: req.ID, Err: "invalid ActionID"})
		return
	}
	if entry, path, ok := readIndex(s.l1, req.ActionID); ok {
		s.stats.localHits.Add(1)
		outputID, _ := hex.DecodeString(entry.OutputID)
		t := timeFromNS(entry.TimeNS)
		_ = s.respond(cacheResponse{ID: req.ID, OutputID: outputID, Size: entry.Size, Time: &t, DiskPath: path})
		return
	}
	if entry, path, ok := s.remote.get(s.l1, req.ActionID); ok {
		outputID, _ := hex.DecodeString(entry.OutputID)
		t := timeFromNS(entry.TimeNS)
		_ = s.respond(cacheResponse{ID: req.ID, OutputID: outputID, Size: entry.Size, Time: &t, DiskPath: path})
		return
	}
	s.stats.misses.Add(1)
	_ = s.respond(cacheResponse{ID: req.ID, Miss: true})
}

func (s *cacheServer) consumePut(req cacheRequest, in *protocolInput) (string, int64, error) {
	if req.BodySize < 0 {
		return "", 0, errors.New("negative BodySize")
	}
	tmp, err := createTempInL1(s.l1)
	if err != nil {
		return "", 0, err
	}
	name := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(name)
		}
	}()
	var n int64
	if req.BodySize > 0 {
		n, err = in.decodeBody(tmp)
		if err == nil && n != req.BodySize {
			err = fmt.Errorf("put body size mismatch: got %d, want %d", n, req.BodySize)
		}
	}
	closeErr := tmp.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return "", 0, err
	}
	ok = true
	return name, n, nil
}

func (s *cacheServer) finishPut(req cacheRequest, tmp string, size int64) {
	defer s.requests.Done()
	if !validID(req.ActionID) {
		_ = os.Remove(tmp)
		_ = s.respond(cacheResponse{ID: req.ID, Err: "invalid ActionID"})
		return
	}
	outputID := req.OutputID
	if len(outputID) == 0 {
		outputID = req.ObjectID
	}
	if !validID(outputID) {
		_ = os.Remove(tmp)
		_ = s.respond(cacheResponse{ID: req.ID, Err: "invalid OutputID"})
		return
	}
	path, err := installOutput(s.l1, tmp, outputID)
	if err != nil {
		// The temporary file already holds the complete object. If the final rename fails,
		// it is still a correct DiskPath for this process; it just won't be reusable as L1.
		path = tmp
	}
	timeNS := time.Now().UnixNano()
	entry := indexEntry{OutputID: hexKey(outputID), Size: size, TimeNS: timeNS}
	_ = writeIndex(s.l1, req.ActionID, entry)
	s.stats.writes.Add(1)
	s.stats.bytesWritten.Add(size)
	_ = s.respond(cacheResponse{ID: req.ID, DiskPath: path})
	if s.remote.configured() && !s.remote.initialRO {
		if size > s.remote.maxRemote {
			s.stats.writeSkippedLarge.Add(1)
		} else {
			task := &uploadTask{}
			s.uploads.Add(1)
			s.uploadsMu.Lock()
			s.pendingUploads[task] = struct{}{}
			s.uploadsMu.Unlock()
			go func() {
				defer s.uploads.Done()
				success, wireBytes := s.remote.put(s.l1, path, req.ActionID, outputID, size, timeNS)
				s.settleUpload(task, success, wireBytes)
			}()
		}
	}
}

func (s *cacheServer) settleUpload(task *uploadTask, success bool, wireBytes int64) {
	if task.settled.CompareAndSwap(false, true) {
		if success {
			s.stats.remoteWrites.Add(1)
			s.stats.bytesWrittenWire.Add(wireBytes)
		} else {
			s.stats.remoteWritesDropped.Add(1)
		}
	}
	s.uploadsMu.Lock()
	delete(s.pendingUploads, task)
	s.uploadsMu.Unlock()
}

func (s *cacheServer) dropPendingUploads() {
	s.uploadsMu.Lock()
	defer s.uploadsMu.Unlock()
	for task := range s.pendingUploads {
		if task.settled.CompareAndSwap(false, true) {
			s.stats.remoteWritesDropped.Add(1)
		}
		delete(s.pendingUploads, task)
	}
}

func (s *cacheServer) drainUploads(timeout time.Duration) {
	done := make(chan struct{})
	go func() {
		s.uploads.Wait()
		close(done)
	}()
	if timeout == 0 {
		<-done
		return
	}
	select {
	case <-done:
	case <-time.After(timeout):
		s.dropPendingUploads()
	}
}

func (s *cacheServer) writeStats() {
	if s.cfg.statsDir == "" {
		return
	}
	stats := statsJSON{
		LocalHits:           s.stats.localHits.Load(),
		RemoteHits:          s.stats.remoteHits.Load(),
		Misses:              s.stats.misses.Load(),
		Writes:              s.stats.writes.Load(),
		WriteSkippedLarge:   s.stats.writeSkippedLarge.Load(),
		BytesRead:           s.stats.bytesRead.Load(),
		BytesWritten:        s.stats.bytesWritten.Load(),
		RemoteErrors:        s.stats.remoteErrors.Load(),
		RemoteReadMS:        s.stats.remoteReadMS.Load(),
		RemoteWrites:        s.stats.remoteWrites.Load(),
		RemoteWritesDropped: s.stats.remoteWritesDropped.Load(),
		BytesReadWire:       s.stats.bytesReadWire.Load(),
		BytesWrittenWire:    s.stats.bytesWrittenWire.Load(),
	}
	data, err := json.Marshal(stats)
	if err != nil {
		return
	}
	if err := os.MkdirAll(s.cfg.statsDir, 0o755); err != nil {
		return
	}
	name := filepath.Join(s.cfg.statsDir, fmt.Sprintf("%d-%d.json", os.Getpid(), time.Now().UnixNano()))
	tmp, err := os.CreateTemp(s.cfg.statsDir, ".stats-*")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	if _, err = tmp.Write(data); err == nil {
		err = tmp.Close()
	} else {
		_ = tmp.Close()
	}
	if err == nil {
		err = os.Rename(tmpName, name)
	}
	if err != nil {
		_ = os.Remove(tmpName)
	}
}

func (s *cacheServer) waitRequests() {
	done := make(chan struct{})
	go func() {
		s.requests.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(s.cfg.closeTimeout):
	}
}

func (s *cacheServer) serve(in *protocolInput) error {
	for {
		var req cacheRequest
		err := in.decode(&req)
		if err == io.EOF {
			s.requests.Wait()
			s.drainUploads(s.cfg.closeTimeout)
			s.writeStats()
			return nil
		}
		if err != nil {
			return err
		}
		switch req.Command {
		case "get":
			s.requests.Add(1)
			go s.handleGet(req)
		case "put":
			tmp, size, err := s.consumePut(req, in)
			if err != nil {
				_ = s.respond(cacheResponse{ID: req.ID, Err: "could not read cache object"})
				continue
			}
			s.requests.Add(1)
			go s.finishPut(req, tmp, size)
		case "close":
			s.waitRequests()
			s.drainUploads(s.cfg.closeTimeout)
			s.writeStats()
			return s.respond(cacheResponse{ID: req.ID})
		default:
			_ = s.respond(cacheResponse{ID: req.ID, Err: "unsupported command"})
		}
	}
}

func run(stdin io.Reader, stdout io.Writer) error {
	// The protocol requires capabilities before anything else: no network or cache
	// initialization is allowed to delay or precede this line.
	if _, err := fmt.Fprintln(stdout, `{"ID":0,"KnownCommands":["get","put","close"]}`); err != nil {
		return err
	}
	cfg := loadConfig()
	server := newCacheServer(stdout, cfg)
	return server.serve(newProtocolInput(stdin))
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--version" {
		fmt.Printf("ci-cache-go %s\n", version)
		return
	}
	if err := run(os.Stdin, os.Stdout); err != nil {
		// Protocol errors are the host's input, not cache failures. They contain no secrets.
		fmt.Fprintf(os.Stderr, "ci-cache-go: %v\n", err)
		os.Exit(1)
	}
}
