// ci-cache-go is a zero-dependency GOCACHEPROG client for the ci-cache Worker.
package main

import (
	"bufio"
	"context"
	"crypto/sha256"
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

var version = "1.2.0"

const (
	defaultMaxRemoteBytes = 100 * 1024 * 1024
	requestTimeout        = 30 * time.Second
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
	localHits         atomic.Int64
	remoteHits        atomic.Int64
	misses            atomic.Int64
	writes            atomic.Int64
	writeSkippedLarge atomic.Int64
	bytesRead         atomic.Int64
	bytesWritten      atomic.Int64
	remoteErrors      atomic.Int64
	remoteReadMS      atomic.Int64
}

type statsJSON struct {
	LocalHits         int64 `json:"local_hits"`
	RemoteHits        int64 `json:"remote_hits"`
	Misses            int64 `json:"misses"`
	Writes            int64 `json:"writes"`
	WriteSkippedLarge int64 `json:"write_skipped_large"`
	BytesRead         int64 `json:"bytes_read"`
	BytesWritten      int64 `json:"bytes_written"`
	RemoteErrors      int64 `json:"remote_errors"`
	RemoteReadMS      int64 `json:"remote_read_ms"`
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
	closeTimeout := 15 * time.Second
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
type protocolInput struct {
	reader *bufio.Reader
	dec    *json.Decoder
}

func newProtocolInput(r io.Reader) *protocolInput {
	br := bufio.NewReaderSize(r, 64*1024)
	return &protocolInput{reader: br, dec: json.NewDecoder(br)}
}

func (p *protocolInput) decode(v any) error {
	return p.dec.Decode(v)
}

func (p *protocolInput) decodeBody(w io.Writer) (int64, error) {
	combined := bufio.NewReaderSize(io.MultiReader(p.dec.Buffered(), p.reader), 64*1024)
	n, err := copyBase64JSONString(combined, w)
	p.reader = combined
	p.dec = json.NewDecoder(combined)
	return n, err
}

type base64StringReader struct {
	r    *bufio.Reader
	done bool
}

func (b *base64StringReader) Read(out []byte) (int, error) {
	if b.done {
		return 0, io.EOF
	}
	if len(out) == 0 {
		return 0, nil
	}
	n := 0
	for n < len(out) {
		c, err := b.r.ReadByte()
		if err != nil {
			if err == io.EOF {
				return n, io.ErrUnexpectedEOF
			}
			return n, err
		}
		if c == '"' {
			b.done = true
			if n == 0 {
				return 0, io.EOF
			}
			return n, io.EOF
		}
		if c == '\\' {
			esc, err := b.r.ReadByte()
			if err != nil {
				return n, io.ErrUnexpectedEOF
			}
			// Go never needs escapes in standard base64. Accept escaped slash only;
			// anything else is malformed input rather than a cache miss-worthy body.
			if esc != '/' {
				return n, fmt.Errorf("unsupported escape in base64 body")
			}
			c = '/'
		}
		out[n] = c
		n++
	}
	return n, nil
}

func skipWhitespace(r *bufio.Reader) (byte, error) {
	for {
		c, err := r.ReadByte()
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

func copyBase64JSONString(r *bufio.Reader, w io.Writer) (int64, error) {
	c, err := skipWhitespace(r)
	if err != nil {
		return 0, err
	}
	if c != '"' {
		return 0, errors.New("put body is not a JSON string")
	}
	dec := base64.NewDecoder(base64.StdEncoding, &base64StringReader{r: r})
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
	base      string
	token     string
	client    *http.Client
	disabled  atomic.Bool
	readOnly  atomic.Bool
	failures  atomic.Int32
	getSem    chan struct{}
	putSem    chan struct{}
	stats     *cacheStats
	maxRemote int64
	initialRO bool
}

func newRemoteClient(cfg config, stats *cacheStats) *remoteClient {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		ForceAttemptHTTP2:     true,
		MaxIdleConnsPerHost:   32,
		DialContext:           dialer.DialContext,
		ResponseHeaderTimeout: 15 * time.Second,
	}
	r := &remoteClient{
		base:      cfg.remoteURL,
		token:     cfg.token,
		client:    &http.Client{Transport: transport},
		getSem:    make(chan struct{}, 16),
		putSem:    make(chan struct{}, 12),
		stats:     stats,
		maxRemote: cfg.maxRemote,
		initialRO: cfg.readOnly,
	}
	if cfg.readOnly {
		r.readOnly.Store(true)
	}
	return r
}

func (r *remoteClient) enabled() bool {
	return r != nil && r.base != "" && r.token != "" && !r.disabled.Load()
}

func (r *remoteClient) noteSuccess() {
	r.failures.Store(0)
}

func (r *remoteClient) noteTransportFailure() {
	if r.failures.Add(1) >= 5 {
		r.disabled.Store(true)
	}
}

func (r *remoteClient) noteStatus(status int) {
	switch {
	case status == http.StatusUnauthorized || status == http.StatusTooManyRequests:
		r.disabled.Store(true)
	case status == http.StatusForbidden:
		r.readOnly.Store(true)
	case status >= 500:
		r.noteTransportFailure()
	}
}

func (r *remoteClient) request(ctx context.Context, method, path string, body io.Reader, size int64, outputID []byte, timeNS int64) (*http.Response, error) {
	if method == http.MethodPut && size == 0 {
		body = http.NoBody
	}
	req, err := http.NewRequestWithContext(ctx, method, r.base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+r.token)
	if method == http.MethodPut {
		req.ContentLength = size
		req.Header.Set("x-go-output-id", hexKey(outputID))
		req.Header.Set("x-go-time-ns", strconv.FormatInt(timeNS, 10))
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	return r.client.Do(req)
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

func (r *remoteClient) get(l1 string, actionID []byte) (indexEntry, string, bool) {
	if !r.enabled() {
		return indexEntry{}, "", false
	}
	r.getSem <- struct{}{}
	defer func() { <-r.getSem }()
	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	resp, err := r.request(ctx, http.MethodGet, "/v1/go/"+hexKey(actionID), nil, 0, nil, 0)
	if err != nil {
		r.stats.remoteErrors.Add(1)
		r.noteTransportFailure()
		return indexEntry{}, "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return indexEntry{}, "", false
	}
	if resp.StatusCode != http.StatusOK {
		r.stats.remoteErrors.Add(1)
		r.noteStatus(resp.StatusCode)
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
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
	tmp, err := createTempInL1(l1)
	if err != nil {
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
	n, copyErr := io.Copy(io.MultiWriter(tmp, hash), resp.Body)
	closeErr := tmp.Close()
	if copyErr != nil || closeErr != nil {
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
	r.noteSuccess()
	r.stats.remoteHits.Add(1)
	r.stats.bytesRead.Add(n)
	r.stats.remoteReadMS.Add(time.Since(start).Milliseconds())
	return entry, path, true
}

func (r *remoteClient) put(path string, actionID, outputID []byte, size int64, timeNS int64) {
	if !r.enabled() || r.readOnly.Load() || size > r.maxRemote {
		return
	}
	r.putSem <- struct{}{}
	defer func() { <-r.putSem }()
	if !r.enabled() || r.readOnly.Load() {
		return
	}
	file, err := os.Open(path)
	if err != nil {
		r.stats.remoteErrors.Add(1)
		return
	}
	defer file.Close()
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	resp, err := r.request(ctx, http.MethodPut, "/v1/go/"+hexKey(actionID), file, size, outputID, timeNS)
	if err != nil {
		r.stats.remoteErrors.Add(1)
		r.noteTransportFailure()
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		r.noteSuccess()
		return
	}
	r.stats.remoteErrors.Add(1)
	r.noteStatus(resp.StatusCode)
}

type cacheServer struct {
	cfg       config
	l1        string
	remote    *remoteClient
	stats     *cacheStats
	outMu     sync.Mutex
	enc       *json.Encoder
	requests  sync.WaitGroup
	uploads   sync.WaitGroup
	closeOnce sync.Once
}

func newCacheServer(stdout io.Writer, cfg config) *cacheServer {
	stats := &cacheStats{}
	return &cacheServer{
		cfg:    cfg,
		l1:     cfg.l1Dir,
		remote: newRemoteClient(cfg, stats),
		stats:  stats,
		enc:    json.NewEncoder(stdout),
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

func (s *cacheServer) consumePut(req cacheRequest, in *protocolInput) (string, [sha256.Size]byte, int64, error) {
	var zero [sha256.Size]byte
	if req.BodySize < 0 {
		return "", zero, 0, errors.New("negative BodySize")
	}
	tmp, err := createTempInL1(s.l1)
	if err != nil {
		return "", zero, 0, err
	}
	name := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(name)
		}
	}()
	hash := sha256.New()
	var n int64
	if req.BodySize > 0 {
		n, err = in.decodeBody(io.MultiWriter(tmp, hash))
		if err == nil && n != req.BodySize {
			err = fmt.Errorf("put body size mismatch: got %d, want %d", n, req.BodySize)
		}
	} else {
		n = 0
	}
	if err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return "", zero, 0, err
	}
	var sum [sha256.Size]byte
	copy(sum[:], hash.Sum(nil))
	ok = true
	return name, sum, n, nil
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
	if s.remote.enabled() && !s.remote.readOnly.Load() {
		if size > s.remote.maxRemote {
			s.stats.writeSkippedLarge.Add(1)
		} else {
			s.uploads.Add(1)
			go func() {
				defer s.uploads.Done()
				s.remote.put(path, req.ActionID, outputID, size, timeNS)
			}()
		}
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
	}
}

func (s *cacheServer) writeStats() {
	if s.cfg.statsDir == "" {
		return
	}
	stats := statsJSON{
		LocalHits:         s.stats.localHits.Load(),
		RemoteHits:        s.stats.remoteHits.Load(),
		Misses:            s.stats.misses.Load(),
		Writes:            s.stats.writes.Load(),
		WriteSkippedLarge: s.stats.writeSkippedLarge.Load(),
		BytesRead:         s.stats.bytesRead.Load(),
		BytesWritten:      s.stats.bytesWritten.Load(),
		RemoteErrors:      s.stats.remoteErrors.Load(),
		RemoteReadMS:      s.stats.remoteReadMS.Load(),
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
			tmp, _, size, err := s.consumePut(req, in)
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
