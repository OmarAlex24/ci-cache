package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func sha(data string) []byte {
	sum := sha256.Sum256([]byte(data))
	return sum[:]
}

type wireResponse struct {
	ID            int64
	Err           string
	KnownCommands []string
	Miss          bool
	OutputID      []byte
	Size          int64
	Time          *time.Time
	DiskPath      string
}

func appendRequest(sb *strings.Builder, id int64, command string, actionID, outputID, body []byte) {
	req := cacheRequest{ID: id, Command: command, ActionID: actionID, OutputID: outputID, BodySize: int64(len(body))}
	if command != "put" {
		req.BodySize = 0
	}
	data, err := json.Marshal(req)
	if err != nil {
		panic(err)
	}
	sb.Write(data)
	sb.WriteString("\n\n") // the go command leaves this blank line after every request
	if command == "put" && len(body) > 0 {
		sb.WriteString(strconv.Quote(base64.StdEncoding.EncodeToString(body)))
		sb.WriteByte('\n')
	}
}

func runProtocol(t *testing.T, input string) (string, error) {
	t.Helper()
	stdinR, stdinW := io.Pipe()
	var stdout bytes.Buffer
	errCh := make(chan error, 1)
	go func() { errCh <- run(stdinR, &stdout) }()
	go func() {
		_, _ = stdinW.Write([]byte(input))
		_ = stdinW.Close()
	}()
	select {
	case err := <-errCh:
		return stdout.String(), err
	case <-time.After(8 * time.Second):
		t.Fatal("cache program did not finish")
		return "", nil
	}
}

func decodeResponses(t *testing.T, output string) (map[int64]wireResponse, []int64) {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(output))
	byID := map[int64]wireResponse{}
	var order []int64
	for {
		var res wireResponse
		if err := dec.Decode(&res); err == io.EOF {
			break
		} else if err != nil {
			t.Fatalf("invalid response JSON %q: %v", output, err)
		}
		byID[res.ID] = res
		order = append(order, res.ID)
	}
	return byID, order
}

func configure(t *testing.T, url string) (string, string) {
	t.Helper()
	l1 := t.TempDir()
	stats := t.TempDir()
	t.Setenv("CI_CACHE_GO_DIR", l1)
	t.Setenv("CI_CACHE_GO_STATS_DIR", stats)
	t.Setenv("CI_CACHE_GO_CLOSE_TIMEOUT", "2s")
	t.Setenv("CI_CACHE_GO_MAX_BYTES", "")
	if url == "" {
		t.Setenv("CI_CACHE_GO_URL", "")
		t.Setenv("CI_CACHE_GO_TOKEN", "")
	} else {
		t.Setenv("CI_CACHE_GO_URL", url)
		t.Setenv("CI_CACHE_GO_TOKEN", "test-session-token")
	}
	return l1, stats
}

func closeInput(id int64) string {
	return fmt.Sprintf("{\"ID\":%d,\"Command\":\"close\"}\n\n", id)
}

func readStatsFile(t *testing.T, dir string) statsJSON {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil || len(files) != 1 {
		t.Fatalf("stats files=%v err=%v", files, err)
	}
	data, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	var stats statsJSON
	if err := json.Unmarshal(data, &stats); err != nil {
		t.Fatal(err)
	}
	return stats
}

func TestVersion(t *testing.T) {
	// Keep this as a compile-time guard for the release workflow's only supported flag.
	if version == "" {
		t.Fatal("empty version")
	}
}

func TestProtocolFramingZeroBytePutAndL1Reuse(t *testing.T) {
	l1, statsDir := configure(t, "")
	action := sha("action-zero")
	body := []byte{}
	output := sha256.Sum256(body)
	var in strings.Builder
	in.WriteString("\n\n") // leading blank lines are whitespace and must be ignored
	appendRequest(&in, 1, "put", action, output[:], body)
	in.WriteString(closeInput(2))

	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if got := responses[0].KnownCommands; len(got) != 3 || got[0] != "get" || got[1] != "put" || got[2] != "close" {
		t.Fatalf("KnownCommands=%v", got)
	}
	putRes := responses[1]
	if putRes.Err != "" || putRes.DiskPath == "" {
		t.Fatalf("bad put response: %+v", putRes)
	}
	st, err := os.Stat(putRes.DiskPath)
	if err != nil || st.Size() != 0 {
		t.Fatalf("zero-byte object not materialized: stat=%v err=%v", st, err)
	}
	in.Reset()
	appendRequest(&in, 1, "get", action, nil, nil)
	in.WriteString(closeInput(2))
	firstStats := readStatsFile(t, statsDir)
	if firstStats.Writes != 1 || firstStats.RemoteErrors != 0 {
		t.Fatalf("unexpected first-process stats: %+v", firstStats)
	}
	statsDir = t.TempDir()
	t.Setenv("CI_CACHE_GO_STATS_DIR", statsDir)
	out, err = runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ = decodeResponses(t, out)
	getRes := responses[1]
	if getRes.Err != "" || getRes.Miss || getRes.Size != 0 || getRes.DiskPath != putRes.DiskPath {
		t.Fatalf("bad get response: %+v", getRes)
	}
	if getRes.Time == nil || getRes.Time.IsZero() {
		t.Fatalf("put/get did not preserve a usable Time: %+v", getRes.Time)
	}
	if hex.EncodeToString(getRes.OutputID) != hex.EncodeToString(output[:]) {
		t.Fatalf("output id mismatch: %x != %x", getRes.OutputID, output)
	}
	if _, err := os.Stat(indexPath(l1, action)); err != nil {
		t.Fatalf("L1 index missing: %v", err)
	}
	stats := readStatsFile(t, statsDir)
	if stats.LocalHits != 1 || stats.Writes != 0 || stats.BytesWritten != 0 || stats.RemoteErrors != 0 {
		t.Fatalf("unexpected stats: %+v", stats)
	}
}

func TestRemotePutZeroByteSendsContentLengthZero(t *testing.T) {
	type uploadHeader struct {
		contentLength    string
		transferEncoding []string
		bodyBytes        int64
	}
	uploads := make(chan uploadHeader, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		n, _ := io.Copy(io.Discard, r.Body)
		uploads <- uploadHeader{
			contentLength:    r.Header.Get("Content-Length"),
			transferEncoding: append([]string(nil), r.TransferEncoding...),
			bodyBytes:        n,
		}
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	action := sha("action-zero-remote")
	body := []byte{}
	output := sha256.Sum256(body)
	var in strings.Builder
	appendRequest(&in, 1, "put", action, output[:], body)
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if responses[1].Err != "" || responses[2].Err != "" {
		t.Fatalf("zero-byte put did not complete cleanly: %+v", responses)
	}
	select {
	case upload := <-uploads:
		if upload.contentLength != "0" {
			t.Fatalf("zero-byte PUT Content-Length header = %q, want %q", upload.contentLength, "0")
		}
		if len(upload.transferEncoding) != 0 {
			t.Fatalf("zero-byte PUT used transfer encoding %v", upload.transferEncoding)
		}
		if upload.bodyBytes != 0 {
			t.Fatalf("zero-byte PUT uploaded %d bytes", upload.bodyBytes)
		}
	case <-time.After(time.Second):
		t.Fatal("close returned before the zero-byte upload")
	}
	if stats := readStatsFile(t, statsDir); stats.RemoteErrors != 0 {
		t.Fatalf("zero-byte PUT counted a remote error: %+v", stats)
	}
}

func TestPutRejectsMalformedActionID(t *testing.T) {
	for name, actionID := range map[string][]byte{
		"empty": {},
		"short": sha("short-action")[:2],
	} {
		t.Run(name, func(t *testing.T) {
			_, _ = configure(t, "")
			body := []byte("x")
			output := sha256.Sum256(body)
			req := cacheRequest{ID: 1, Command: "put", ActionID: actionID, OutputID: output[:], BodySize: int64(len(body))}
			data, err := json.Marshal(req)
			if err != nil {
				t.Fatal(err)
			}
			var in strings.Builder
			in.Write(data)
			in.WriteString("\n\n")
			in.WriteString(strconv.Quote(base64.StdEncoding.EncodeToString(body)))
			in.WriteByte('\n')
			in.WriteString(closeInput(2))
			out, err := runProtocol(t, in.String())
			if err != nil {
				t.Fatal(err)
			}
			responses, _ := decodeResponses(t, out)
			if responses[1].Err != "invalid ActionID" || responses[1].DiskPath != "" {
				t.Fatalf("malformed ActionID response: %+v", responses[1])
			}
			if responses[2].Err != "" {
				t.Fatalf("close after malformed ActionID failed: %+v", responses[2])
			}
		})
	}
}

func populateL1(t *testing.T, l1 string, actionID, outputID, body []byte, timeNS int64) string {
	t.Helper()
	path := outputPath(l1, outputID)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o644); err != nil {
		t.Fatal(err)
	}
	entry := indexEntry{OutputID: hex.EncodeToString(outputID), Size: int64(len(body)), TimeNS: timeNS}
	if err := writeIndex(l1, actionID, entry); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestConcurrentResponsesMayBeOutOfOrder(t *testing.T) {
	actionSlow := sha("action-slow")
	body := []byte("remote body")
	output := sha256.Sum256(body)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(100 * time.Millisecond)
		w.Header().Set("x-go-output-id", hex.EncodeToString(output[:]))
		w.Header().Set("x-go-time-ns", "123456789")
		_, _ = w.Write(body)
	}))
	defer server.Close()
	l1, _ := configure(t, server.URL)
	actionFast := sha("action-fast")
	fastOutput := sha("fast-output")
	fastPath := populateL1(t, l1, actionFast, fastOutput, []byte("fast"), 777)

	var in strings.Builder
	appendRequest(&in, 1, "get", actionSlow, nil, nil)
	appendRequest(&in, 2, "get", actionFast, nil, nil)
	in.WriteString(closeInput(3))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, order := decodeResponses(t, out)
	if len(order) != 4 || order[1] != 2 || order[2] != 1 {
		t.Fatalf("responses were not concurrent/out-of-order: %v", order)
	}
	if responses[1].Miss || responses[1].Err != "" || responses[2].DiskPath != fastPath {
		t.Fatalf("bad responses: 1=%+v 2=%+v", responses[1], responses[2])
	}
}

func TestRemoteGetVerifiesHashStoresL1AndPreservesTime(t *testing.T) {
	action := sha("action-remote")
	body := []byte("verified remote body")
	output := sha256.Sum256(body)
	const timeNS = int64(1712345678901234567)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/go/"+hex.EncodeToString(action) {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer test-session-token" {
			t.Errorf("missing bearer token")
		}
		if r.Header.Get("x-go-accept-encoding") != "gzip" {
			t.Errorf("x-go-accept-encoding = %q, want gzip", r.Header.Get("x-go-accept-encoding"))
		}
		w.Header().Set("x-go-output-id", hex.EncodeToString(output[:]))
		w.Header().Set("x-go-time-ns", strconv.FormatInt(timeNS, 10))
		_, _ = w.Write(body)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	var in strings.Builder
	appendRequest(&in, 1, "get", action, nil, nil)
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	res := responses[1]
	if res.Err != "" || res.Miss || res.Size != int64(len(body)) || res.Time == nil || res.Time.UnixNano() != timeNS {
		t.Fatalf("bad remote hit response: %+v", res)
	}
	data, err := os.ReadFile(res.DiskPath)
	if err != nil || !bytes.Equal(data, body) {
		t.Fatalf("L1 object mismatch: %q err=%v", data, err)
	}
	stats := readStatsFile(t, statsDir)
	if stats.RemoteHits != 1 || stats.BytesRead != int64(len(body)) || stats.RemoteReadMS < 0 {
		t.Fatalf("unexpected remote stats: %+v", stats)
	}

	// A second process in the same workspace hits L1 without any network server.
	t.Setenv("CI_CACHE_GO_URL", "")
	t.Setenv("CI_CACHE_GO_TOKEN", "")
	stats2dir := t.TempDir()
	t.Setenv("CI_CACHE_GO_STATS_DIR", stats2dir)
	in.Reset()
	appendRequest(&in, 1, "get", action, nil, nil)
	in.WriteString(closeInput(2))
	out, err = runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ = decodeResponses(t, out)
	res = responses[1]
	if res.Miss || res.Time == nil || res.Time.UnixNano() != timeNS {
		t.Fatalf("bad L1 reuse response: %+v", res)
	}
	stats = readStatsFile(t, stats2dir)
	if stats.LocalHits != 1 || stats.RemoteHits != 0 {
		t.Fatalf("unexpected reuse stats: %+v", stats)
	}
}

func TestCorruptedRemoteBodyIsNeverTrusted(t *testing.T) {
	action := sha("action-corrupt")
	body := []byte("corrupted")
	goodOutput := sha256.Sum256([]byte("different"))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("x-go-output-id", hex.EncodeToString(goodOutput[:]))
		_, _ = w.Write(body)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	var in strings.Builder
	appendRequest(&in, 1, "get", action, nil, nil)
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if res := responses[1]; !res.Miss || res.Err != "" || res.DiskPath != "" {
		t.Fatalf("corrupt body must fail open as a miss: %+v", res)
	}
	if stats := readStatsFile(t, statsDir); stats.Misses != 1 || stats.RemoteErrors != 1 || stats.RemoteHits != 0 {
		t.Fatalf("unexpected corrupt stats: %+v", stats)
	}
}

type uploadedObject struct {
	path          string
	outputID      string
	timeNS        string
	encoding      string
	contentLength int64
	body          []byte
}

func gunzip(t *testing.T, data []byte) []byte {
	t.Helper()
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	plain, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	return plain
}

func gzipData(t *testing.T, data []byte) []byte {
	t.Helper()
	var compressed bytes.Buffer
	writer, err := gzip.NewWriterLevel(&compressed, gzip.BestSpeed)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return compressed.Bytes()
}

func highEntropyBytes(n int) []byte {
	out := make([]byte, 0, n)
	for i := 0; len(out) < n; i++ {
		sum := sha256.Sum256([]byte(fmt.Sprintf("entropy-%d", i)))
		out = append(out, sum[:]...)
	}
	return out[:n]
}

func TestPutStreamsLargeBodyAndUploadsToRemoteBeforeClose(t *testing.T) {
	uploads := make(chan uploadedObject, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		body, _ := io.ReadAll(r.Body)
		uploads <- uploadedObject{
			path:          r.URL.Path,
			outputID:      r.Header.Get("x-go-output-id"),
			timeNS:        r.Header.Get("x-go-time-ns"),
			encoding:      r.Header.Get("x-go-encoding"),
			contentLength: r.ContentLength,
			body:          body,
		}
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	action := sha("action-large")
	body := bytes.Repeat([]byte("0123456789abcdef"), 256*1024) // 4 MiB
	output := sha256.Sum256(body)
	var in strings.Builder
	appendRequest(&in, 1, "put", action, output[:], body)
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if responses[1].Err != "" || responses[1].DiskPath == "" || responses[2].Err != "" {
		t.Fatalf("bad responses: %+v", responses)
	}
	select {
	case upload := <-uploads:
		if upload.path != "/v1/go/"+hex.EncodeToString(action) {
			t.Fatalf("upload used wrong action key: %s", upload.path)
		}
		if upload.outputID != hex.EncodeToString(output[:]) {
			t.Fatalf("uploaded object mismatch: output=%s", upload.outputID)
		}
		if upload.encoding != "gzip" {
			t.Fatalf("compressible large object uploaded with encoding %q", upload.encoding)
		}
		if upload.contentLength != int64(len(upload.body)) || int64(len(upload.body)) >= int64(len(body)) {
			t.Fatalf("compressed upload lengths: content-length=%d body=%d original=%d", upload.contentLength, len(upload.body), len(body))
		}
		if plain := gunzip(t, upload.body); !bytes.Equal(plain, body) {
			t.Fatalf("gzip upload round trip mismatch: got %d bytes, want %d", len(plain), len(body))
		}
		if _, err := strconv.ParseInt(upload.timeNS, 10, 64); err != nil {
			t.Fatalf("invalid x-go-time-ns %q", upload.timeNS)
		}
	case <-time.After(time.Second):
		t.Fatal("close returned before draining the async upload")
	}
	stats := readStatsFile(t, statsDir)
	if stats.Writes != 1 || stats.BytesWritten != int64(len(body)) || stats.WriteSkippedLarge != 0 {
		t.Fatalf("unexpected write stats: %+v", stats)
	}
	if stats.RemoteWrites != 1 || stats.RemoteWritesDropped != 0 || stats.BytesWrittenWire == 0 || stats.BytesWrittenWire >= stats.BytesWritten {
		t.Fatalf("unexpected remote wire stats: %+v", stats)
	}
}

func TestLegacyObjectIDAndMaxRemoteBytes(t *testing.T) {
	var puts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		puts.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	t.Setenv("CI_CACHE_GO_MAX_BYTES", "3")
	action := sha("action-legacy")
	body := []byte("1234")
	output := sha256.Sum256(body)
	var in strings.Builder
	req := cacheRequest{ID: 1, Command: "put", ActionID: action, ObjectID: output[:], BodySize: int64(len(body))}
	data, _ := json.Marshal(req)
	in.Write(data)
	in.WriteString("\n\n")
	in.WriteString(strconv.Quote(base64.StdEncoding.EncodeToString(body)))
	in.WriteByte('\n')
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if responses[1].Err != "" || responses[1].DiskPath == "" {
		t.Fatalf("legacy ObjectID was not accepted: %+v", responses[1])
	}
	if puts.Load() != 0 {
		t.Fatalf("oversized object was uploaded despite max bytes")
	}
	if stats := readStatsFile(t, statsDir); stats.WriteSkippedLarge != 1 {
		t.Fatalf("unexpected skip stats: %+v", stats)
	}
}

func TestRemoteHTTPFailuresAlwaysFailOpen(t *testing.T) {
	for _, status := range []int{401, 403, 413, 500} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(status)
			}))
			defer server.Close()
			_, statsDir := configure(t, server.URL)
			action := sha("action-status-" + strconv.Itoa(status))
			body := []byte("x")
			output := sha256.Sum256(body)
			var in strings.Builder
			appendRequest(&in, 1, "get", action, nil, nil)
			appendRequest(&in, 2, "put", action, output[:], body)
			in.WriteString(closeInput(3))
			out, err := runProtocol(t, in.String())
			if err != nil {
				t.Fatal(err)
			}
			responses, _ := decodeResponses(t, out)
			if res := responses[1]; !res.Miss || res.Err != "" {
				t.Fatalf("status %d get did not fail open: %+v", status, res)
			}
			if res := responses[2]; res.Err != "" || res.DiskPath == "" {
				t.Fatalf("status %d put broke the build: %+v", status, res)
			}
			if res := responses[3]; res.Err != "" {
				t.Fatalf("close error for status %d: %+v", status, res)
			}
			if stats := readStatsFile(t, statsDir); stats.RemoteErrors == 0 {
				t.Fatalf("status %d was not counted as a remote error: %+v", status, stats)
			}
		})
	}
}

func TestUnreachableRemoteAndReadOnlyDoNotBreakBuild(t *testing.T) {
	_, statsDir := configure(t, "http://127.0.0.1:1")
	t.Setenv("CI_CACHE_GO_READONLY", "1")
	action := sha("action-unreachable")
	body := []byte("offline")
	output := sha256.Sum256(body)
	var in strings.Builder
	appendRequest(&in, 1, "get", action, nil, nil)
	appendRequest(&in, 2, "put", action, output[:], body)
	in.WriteString(closeInput(3))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if !responses[1].Miss || responses[1].Err != "" || responses[2].Err != "" || responses[3].Err != "" {
		t.Fatalf("offline/read-only responses did not fail open: %+v", responses)
	}
	stats := readStatsFile(t, statsDir)
	if stats.Misses != 1 || stats.Writes != 1 {
		t.Fatalf("unexpected offline stats: %+v", stats)
	}
}

func TestGetCircuitBreakerDisablesAfterTenTransportFailures(t *testing.T) {
	stats := &cacheStats{}
	r := newRemoteClient(config{remoteURL: "http://127.0.0.1:1", token: "token", l1Dir: t.TempDir(), maxRemote: defaultMaxRemoteBytes}, stats)
	for range breakerFailureLimit {
		_, _, _ = r.get(t.TempDir(), sha("never-indexed"))
	}
	if !r.getDisabled.Load() {
		t.Fatal("GETs were not disabled after ten consecutive network errors")
	}
	if r.putDisabled.Load() {
		t.Fatal("GET transport failures disabled PUTs")
	}
}

func TestReadOnlyEnvPreventsRemotePut(t *testing.T) {
	var puts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		puts.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	t.Setenv("CI_CACHE_GO_READONLY", "1")
	action := sha("action-ro")
	body := []byte("ro")
	output := sha256.Sum256(body)
	var in strings.Builder
	appendRequest(&in, 1, "put", action, output[:], body)
	in.WriteString(closeInput(2))
	if _, err := runProtocol(t, in.String()); err != nil {
		t.Fatal(err)
	}
	if puts.Load() != 0 {
		t.Fatal("read-only process wrote to the remote cache")
	}
	if stats := readStatsFile(t, statsDir); stats.RemoteWrites != 0 || stats.RemoteWritesDropped != 0 {
		t.Fatalf("intentional read-only mode must not report dropped uploads: %+v", stats)
	}
}

func TestGzipWireRoundTripAndWireStats(t *testing.T) {
	type storedObject struct {
		body     []byte
		outputID string
		timeNS   string
		encoding string
	}
	var mu sync.Mutex
	objects := make(map[string]storedObject)
	var putWireBytes atomic.Int64
	var sawAcceptGzip atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			body, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			putWireBytes.Store(int64(len(body)))
			mu.Lock()
			objects[r.URL.Path] = storedObject{
				body:     body,
				outputID: r.Header.Get("x-go-output-id"),
				timeNS:   r.Header.Get("x-go-time-ns"),
				encoding: r.Header.Get("x-go-encoding"),
			}
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
		case http.MethodGet:
			if r.Header.Get("x-go-accept-encoding") == "gzip" {
				sawAcceptGzip.Store(true)
			}
			mu.Lock()
			object, ok := objects[r.URL.Path]
			mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("x-go-output-id", object.outputID)
			w.Header().Set("x-go-time-ns", object.timeNS)
			if object.encoding != "" {
				w.Header().Set("x-go-encoding", object.encoding)
			}
			_, _ = w.Write(object.body)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer server.Close()

	_, putStatsDir := configure(t, server.URL)
	action := sha("action-gzip-roundtrip")
	body := bytes.Repeat([]byte("abcdefghijklmnopqrstuvwxyz012345"), 4096)
	output := sha256.Sum256(body)
	var in strings.Builder
	appendRequest(&in, 1, "put", action, output[:], body)
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if responses[1].Err != "" || responses[2].Err != "" {
		t.Fatalf("compressing put did not complete: %+v", responses)
	}
	key := "/v1/go/" + hex.EncodeToString(action)
	mu.Lock()
	stored, ok := objects[key]
	mu.Unlock()
	if !ok {
		t.Fatal("compressed object was not uploaded")
	}
	if stored.encoding != "gzip" {
		t.Fatalf("compressible object stored with encoding %q", stored.encoding)
	}
	if !bytes.Equal(gunzip(t, stored.body), body) {
		t.Fatal("server received a gzip body that does not decompress to the L1 object")
	}
	putStats := readStatsFile(t, putStatsDir)
	if putStats.RemoteWrites != 1 || putStats.RemoteWritesDropped != 0 {
		t.Fatalf("unexpected remote write accounting: %+v", putStats)
	}
	if putStats.BytesWritten != int64(len(body)) || putStats.BytesWrittenWire != int64(len(stored.body)) || putStats.BytesWrittenWire >= putStats.BytesWritten {
		t.Fatalf("wire write stats do not reflect compression: %+v stored=%d", putStats, len(stored.body))
	}

	t.Setenv("CI_CACHE_GO_DIR", t.TempDir())
	getStatsDir := t.TempDir()
	t.Setenv("CI_CACHE_GO_STATS_DIR", getStatsDir)
	in.Reset()
	appendRequest(&in, 1, "get", action, nil, nil)
	in.WriteString(closeInput(2))
	out, err = runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ = decodeResponses(t, out)
	res := responses[1]
	if res.Err != "" || res.Miss || res.Size != int64(len(body)) {
		t.Fatalf("gzip object did not hit after decompression: %+v", res)
	}
	installed, err := os.ReadFile(res.DiskPath)
	if err != nil || !bytes.Equal(installed, body) {
		t.Fatalf("decompressed L1 object mismatch: len=%d err=%v", len(installed), err)
	}
	if !sawAcceptGzip.Load() {
		t.Fatal("GET did not advertise gzip support")
	}
	getStats := readStatsFile(t, getStatsDir)
	if getStats.RemoteHits != 1 || getStats.BytesRead != int64(len(body)) || getStats.BytesReadWire != int64(len(stored.body)) || getStats.BytesReadWire >= getStats.BytesRead {
		t.Fatalf("wire read stats do not reflect compression: %+v stored=%d", getStats, len(stored.body))
	}
}

func TestSmallAndIncompressibleObjectsUploadRaw(t *testing.T) {
	var mu sync.Mutex
	uploads := make(map[string]uploadedObject)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		uploads[r.URL.Path] = uploadedObject{encoding: r.Header.Get("x-go-encoding"), body: body}
		mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)

	smallAction := sha("action-small-raw")
	small := bytes.Repeat([]byte("s"), 100)
	smallOutput := sha256.Sum256(small)
	incompressibleAction := sha("action-incompressible-raw")
	incompressible := highEntropyBytes(2048)
	incompressibleOutput := sha256.Sum256(incompressible)
	var in strings.Builder
	appendRequest(&in, 1, "put", smallAction, smallOutput[:], small)
	appendRequest(&in, 2, "put", incompressibleAction, incompressibleOutput[:], incompressible)
	in.WriteString(closeInput(3))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if responses[1].Err != "" || responses[2].Err != "" || responses[3].Err != "" {
		t.Fatalf("raw puts did not complete: %+v", responses)
	}
	for actionHex, body := range map[string][]byte{hex.EncodeToString(smallAction): small, hex.EncodeToString(incompressibleAction): incompressible} {
		mu.Lock()
		upload, ok := uploads["/v1/go/"+actionHex]
		mu.Unlock()
		if !ok {
			t.Fatalf("object %s was not uploaded", actionHex)
		}
		if upload.encoding != "" || !bytes.Equal(upload.body, body) {
			t.Fatalf("raw object uploaded encoded or corrupted: encoding=%q body=%d want=%d", upload.encoding, len(upload.body), len(body))
		}
	}
	stats := readStatsFile(t, statsDir)
	wantWire := int64(len(small) + len(incompressible))
	if stats.RemoteWrites != 2 || stats.RemoteWritesDropped != 0 || stats.BytesWrittenWire != wantWire {
		t.Fatalf("unexpected raw write stats: %+v want wire %d", stats, wantWire)
	}
}

func TestCorruptGzipAndHashMismatchAfterDecompressionAreMisses(t *testing.T) {
	for name, encoded := range map[string]func(t *testing.T, plain []byte) []byte{
		"corrupt gzip": func(t *testing.T, plain []byte) []byte {
			t.Helper()
			return []byte("this is not a gzip stream")
		},
		"hash mismatch after decompression": func(t *testing.T, plain []byte) []byte {
			t.Helper()
			return gzipData(t, []byte("different uncompressed bytes"))
		},
	} {
		t.Run(name, func(t *testing.T) {
			action := sha("action-bad-gzip-" + name)
			plain := []byte("correct uncompressed object")
			output := sha256.Sum256(plain)
			encodedBody := encoded(t, plain)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("x-go-output-id", hex.EncodeToString(output[:]))
				w.Header().Set("x-go-encoding", "gzip")
				_, _ = w.Write(encodedBody)
			}))
			defer server.Close()
			l1, statsDir := configure(t, server.URL)
			var in strings.Builder
			appendRequest(&in, 1, "get", action, nil, nil)
			in.WriteString(closeInput(2))
			out, err := runProtocol(t, in.String())
			if err != nil {
				t.Fatal(err)
			}
			responses, _ := decodeResponses(t, out)
			if res := responses[1]; !res.Miss || res.Err != "" || res.DiskPath != "" {
				t.Fatalf("bad gzip object did not fail open as a miss: %+v", res)
			}
			if _, err := os.Stat(outputPath(l1, output[:])); !os.IsNotExist(err) {
				t.Fatalf("corrupt object exists in L1: %v", err)
			}
			if _, err := os.Stat(indexPath(l1, action)); !os.IsNotExist(err) {
				t.Fatalf("corrupt object index exists in L1: %v", err)
			}
			stats := readStatsFile(t, statsDir)
			if stats.Misses != 1 || stats.RemoteErrors != 1 || stats.RemoteHits != 0 {
				t.Fatalf("unexpected corrupt gzip stats: %+v", stats)
			}
		})
	}
}

func TestUnexpectedRemoteEncodingIsACleanMiss(t *testing.T) {
	action := sha("action-unexpected-encoding")
	body := []byte("plain")
	output := sha256.Sum256(body)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("x-go-output-id", hex.EncodeToString(output[:]))
		w.Header().Set("x-go-encoding", "br")
		_, _ = w.Write(body)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	var in strings.Builder
	appendRequest(&in, 1, "get", action, nil, nil)
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if res := responses[1]; !res.Miss || res.Err != "" {
		t.Fatalf("unexpected encoding did not fail open as a miss: %+v", res)
	}
	if stats := readStatsFile(t, statsDir); stats.RemoteErrors != 1 || stats.RemoteHits != 0 {
		t.Fatalf("unexpected encoding stats: %+v", stats)
	}
}

func TestTransient503IsRetriedOnceForGetAndPut(t *testing.T) {
	action := sha("action-retry")
	body := []byte("retry body")
	output := sha256.Sum256(body)
	var getCalls, putCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			if getCalls.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("x-go-output-id", hex.EncodeToString(output[:]))
			_, _ = w.Write(body)
		case http.MethodPut:
			_, _ = io.Copy(io.Discard, r.Body)
			if putCalls.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusCreated)
		}
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	var in strings.Builder
	appendRequest(&in, 1, "get", action, nil, nil)
	appendRequest(&in, 2, "put", action, output[:], body)
	in.WriteString(closeInput(3))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if responses[1].Miss || responses[1].Err != "" || responses[2].Err != "" || responses[3].Err != "" {
		t.Fatalf("transient 503 did not retry cleanly: %+v", responses)
	}
	if getCalls.Load() != 2 || putCalls.Load() != 2 {
		t.Fatalf("retry counts: GET=%d PUT=%d, want 2 each", getCalls.Load(), putCalls.Load())
	}
	stats := readStatsFile(t, statsDir)
	if stats.RemoteErrors != 0 || stats.RemoteHits != 1 || stats.RemoteWrites != 1 || stats.RemoteWritesDropped != 0 {
		t.Fatalf("successful retries must not count as errors or drops: %+v", stats)
	}
}

func TestPutCircuitBreakerDoesNotDisableGets(t *testing.T) {
	getAction := sha("action-breaker-get")
	getBody := []byte("get still works")
	getOutput := sha256.Sum256(getBody)
	var putCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			putCalls.Add(1)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("x-go-output-id", hex.EncodeToString(getOutput[:]))
		_, _ = w.Write(getBody)
	}))
	defer server.Close()

	stats := &cacheStats{}
	l1 := t.TempDir()
	r := newRemoteClient(config{remoteURL: server.URL, token: "token", l1Dir: l1, maxRemote: defaultMaxRemoteBytes}, stats)
	putAction := sha("action-breaker-put")
	putBody := []byte("x")
	putOutput := sha256.Sum256(putBody)
	putPath := filepath.Join(l1, "put-object")
	if err := os.WriteFile(putPath, putBody, 0o644); err != nil {
		t.Fatal(err)
	}
	for range breakerFailureLimit {
		if ok, _ := r.put(l1, putPath, putAction, putOutput[:], int64(len(putBody)), 1); ok {
			t.Fatal("PUT unexpectedly succeeded against a 500 server")
		}
	}
	if !r.putDisabled.Load() {
		t.Fatal("PUT circuit breaker did not trip after ten consecutive failures")
	}
	if r.getDisabled.Load() {
		t.Fatal("PUT failures disabled GETs")
	}
	callsAfterBreaker := putCalls.Load()
	if ok, _ := r.put(l1, putPath, putAction, putOutput[:], int64(len(putBody)), 1); ok {
		t.Fatal("PUT succeeded after its circuit breaker tripped")
	}
	if putCalls.Load() != callsAfterBreaker {
		t.Fatal("disabled PUT circuit still sent a request")
	}
	if _, _, ok := r.get(l1, getAction); !ok {
		t.Fatal("GET did not hit remote after the PUT circuit breaker tripped")
	}
}

func TestSmallPutFastLaneBypassesLargePutQueue(t *testing.T) {
	largeStarted := make(chan struct{}, 24)
	releaseLarge := make(chan struct{})
	smallStarted := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		switch r.Header.Get("x-go-time-ns") {
		case "1":
			largeStarted <- struct{}{}
			<-releaseLarge
		case "2":
			smallStarted <- struct{}{}
		}
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	released := false
	defer func() {
		if !released {
			close(releaseLarge)
		}
	}()

	stats := &cacheStats{}
	l1 := t.TempDir()
	r := newRemoteClient(config{remoteURL: server.URL, token: "token", l1Dir: l1, maxRemote: defaultMaxRemoteBytes}, stats)
	largeBody := bytes.Repeat([]byte("large"), (smallPutMaxBytes/5)+1)
	largePath := filepath.Join(l1, "large-object")
	if err := os.WriteFile(largePath, largeBody, 0o644); err != nil {
		t.Fatal(err)
	}
	largeOutput := sha256.Sum256(largeBody)
	largeAction := sha("action-large-lane")
	var largeWG sync.WaitGroup
	for range cap(r.putSem) {
		largeWG.Add(1)
		go func() {
			defer largeWG.Done()
			_, _ = r.put(l1, largePath, largeAction, largeOutput[:], int64(len(largeBody)), 1)
		}()
	}
	for range cap(r.putSem) {
		select {
		case <-largeStarted:
		case <-time.After(4 * time.Second):
			t.Fatal("large PUTs did not occupy the large-object lane")
		}
	}

	smallBody := []byte("small metadata object")
	smallPath := filepath.Join(l1, "small-object")
	if err := os.WriteFile(smallPath, smallBody, 0o644); err != nil {
		t.Fatal(err)
	}
	smallOutput := sha256.Sum256(smallBody)
	smallDone := make(chan struct{})
	go func() {
		_, _ = r.put(l1, smallPath, sha("action-small-lane"), smallOutput[:], int64(len(smallBody)), 2)
		close(smallDone)
	}()
	select {
	case <-smallStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("small PUT waited behind large PUTs instead of using the fast lane")
	}
	select {
	case <-smallDone:
	case <-time.After(2 * time.Second):
		t.Fatal("small PUT did not finish while large PUTs were blocked")
	}
	close(releaseLarge)
	released = true
	largeWG.Wait()
}

func TestFailedRemoteWriteIsReportedDropped(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	_, statsDir := configure(t, server.URL)
	action := sha("action-failed-write")
	body := []byte("x")
	output := sha256.Sum256(body)
	var in strings.Builder
	appendRequest(&in, 1, "put", action, output[:], body)
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if responses[1].Err != "" || responses[2].Err != "" {
		t.Fatalf("failed remote write broke the local build: %+v", responses)
	}
	stats := readStatsFile(t, statsDir)
	if stats.RemoteErrors != 1 || stats.RemoteWrites != 0 || stats.RemoteWritesDropped != 1 {
		t.Fatalf("failed upload was not accurately reported: %+v", stats)
	}
}

func TestCloseTimeoutReportsUndrainedUploadsDropped(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		<-release
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	released := false
	defer func() {
		if !released {
			close(release)
		}
	}()
	_, statsDir := configure(t, server.URL)
	t.Setenv("CI_CACHE_GO_CLOSE_TIMEOUT", "50ms")
	action := sha("action-close-timeout")
	body := []byte("x")
	output := sha256.Sum256(body)
	var in strings.Builder
	appendRequest(&in, 1, "put", action, output[:], body)
	in.WriteString(closeInput(2))
	out, err := runProtocol(t, in.String())
	if err != nil {
		t.Fatal(err)
	}
	responses, _ := decodeResponses(t, out)
	if responses[1].Err != "" || responses[2].Err != "" {
		t.Fatalf("close timeout broke the local build: %+v", responses)
	}
	stats := readStatsFile(t, statsDir)
	if stats.RemoteWrites != 0 || stats.RemoteWritesDropped != 1 {
		t.Fatalf("undrained upload was not reported as dropped: %+v", stats)
	}
	close(release)
	released = true
}

func TestPrepareUploadPayloadUsesTemporaryFileForLargeCompressibleObjects(t *testing.T) {
	l1 := t.TempDir()
	body := bytes.Repeat([]byte("compressible-large-object"), (gzipMemoryMaxBytes/25)+1)
	path := filepath.Join(l1, "large")
	if err := os.WriteFile(path, body, 0o644); err != nil {
		t.Fatal(err)
	}
	payload, err := prepareUploadPayload(l1, path, int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	if payload.encoding != "gzip" || payload.size >= int64(len(body)) {
		t.Fatalf("large compressible payload: encoding=%q size=%d original=%d", payload.encoding, payload.size, len(body))
	}
	reader, err := payload.open()
	if err != nil {
		t.Fatal(err)
	}
	file, ok := reader.(*os.File)
	if !ok {
		t.Fatalf("large compressed payload did not use a file-backed reader: %T", reader)
	}
	tmpName := file.Name()
	compressed, err := io.ReadAll(reader)
	_ = reader.Close()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gunzip(t, compressed), body) {
		t.Fatal("file-backed gzip payload does not round trip")
	}
	payload.cleanup()
	if _, err := os.Stat(tmpName); !os.IsNotExist(err) {
		t.Fatalf("compressed temporary file was not removed: %v", err)
	}
}

func TestZeroByteUploadPayloadDoesNotOpenFileDescriptor(t *testing.T) {
	payload := rawUploadPayload("/nonexistent/should-not-be-opened", 0)
	reader, err := payload.open()
	if err != nil {
		t.Fatalf("zero-byte payload unexpectedly opened disk file: %v", err)
	}
	if reader != http.NoBody {
		t.Fatalf("zero-byte payload reader = %T, want http.NoBody", reader)
	}
	_ = reader.Close()
	payload.cleanup()
}

func TestRemoteGet404DrainsBodyAndReusesConnection(t *testing.T) {
	var newConns atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"code":"not_found","message":"Object not found"}`))
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			newConns.Add(1)
		}
	}
	server.Start()
	defer server.Close()

	stats := &cacheStats{}
	l1 := t.TempDir()
	r := newRemoteClient(config{remoteURL: server.URL, token: "token", l1Dir: l1, maxRemote: defaultMaxRemoteBytes}, stats)
	for i := range 25 {
		if _, _, ok := r.get(l1, sha(fmt.Sprintf("missing-%d", i))); ok {
			t.Fatalf("request %d unexpectedly hit", i)
		}
	}
	if got := newConns.Load(); got != 1 {
		t.Fatalf("404 misses opened %d TCP connections, want 1 (keep-alive reuse)", got)
	}
}

func TestProtocolInputDecodeBody500PutsNoNesting(t *testing.T) {
	var in strings.Builder
	expected := make([][]byte, 500)
	for i := range expected {
		var body []byte
		switch {
		case i%17 == 0:
			body = nil
		case i%11 == 0:
			// Contains bytes that encode with '/' in base64 so we can also exercise escaped '\/'.
			body = bytes.Repeat([]byte{0xff, 0xfe, 0xfd, byte(i)}, 128)
		default:
			body = bytes.Repeat([]byte(fmt.Sprintf("payload-%03d-", i)), (i%19)+1)
		}
		expected[i] = body
		action := sha(fmt.Sprintf("action-%d", i))
		output := sha256.Sum256(body)
		req := cacheRequest{ID: int64(i + 1), Command: "put", ActionID: action, OutputID: output[:], BodySize: int64(len(body))}
		data, err := json.Marshal(req)
		if err != nil {
			t.Fatal(err)
		}
		in.Write(data)
		in.WriteString("\n\n")
		if len(body) > 0 {
			encoded := base64.StdEncoding.EncodeToString(body)
			if i%11 == 0 {
				encoded = strings.ReplaceAll(encoded, "/", `\/`)
			}
			in.WriteByte('"')
			in.WriteString(encoded)
			in.WriteString("\"\n")
		}
	}
	in.WriteString(closeInput(501))

	p := newProtocolInput(strings.NewReader(in.String()))
	initialReader := p.reader
	for i, want := range expected {
		var req cacheRequest
		if err := p.decode(&req); err != nil {
			t.Fatalf("put %d decode header: %v", i, err)
		}
		if req.ID != int64(i+1) || req.Command != "put" || req.BodySize != int64(len(want)) {
			t.Fatalf("put %d bad header: %+v", i, req)
		}
		if req.BodySize > 0 {
			var got bytes.Buffer
			n, err := p.decodeBody(&got)
			if err != nil {
				t.Fatalf("put %d decodeBody: %v", i, err)
			}
			if n != int64(len(want)) || !bytes.Equal(got.Bytes(), want) {
				t.Fatalf("put %d body mismatch: got %d bytes, want %d", i, n, len(want))
			}
		}
		if p.reader != initialReader {
			t.Fatalf("put %d replaced p.reader (nested reader leak)", i)
		}
	}
	var closeReq cacheRequest
	if err := p.decode(&closeReq); err != nil {
		t.Fatalf("decode close: %v", err)
	}
	if closeReq.ID != 501 || closeReq.Command != "close" {
		t.Fatalf("unexpected close request: %+v", closeReq)
	}
}

func TestPutClientConnectionPoolCoversBothLanes(t *testing.T) {
	r := newRemoteClient(config{remoteURL: "http://127.0.0.1:1", token: "token", l1Dir: t.TempDir(), maxRemote: defaultMaxRemoteBytes}, &cacheStats{})
	transport, ok := r.putClient.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("putClient transport = %T, want *http.Transport", r.putClient.Transport)
	}
	want := cap(r.putSem) + cap(r.smallPutSem)
	if transport.MaxConnsPerHost < want {
		t.Fatalf("putClient MaxConnsPerHost = %d, want >= %d (putSem + smallPutSem)", transport.MaxConnsPerHost, want)
	}
}
