package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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
	path     string
	outputID string
	timeNS   string
	body     []byte
}

func TestPutStreamsLargeBodyAndUploadsToRemoteBeforeClose(t *testing.T) {
	uploads := make(chan uploadedObject, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		body, _ := io.ReadAll(r.Body)
		uploads <- uploadedObject{path: r.URL.Path, outputID: r.Header.Get("x-go-output-id"), timeNS: r.Header.Get("x-go-time-ns"), body: body}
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
		if upload.outputID != hex.EncodeToString(output[:]) || !bytes.Equal(upload.body, body) {
			t.Fatalf("uploaded object mismatch: output=%s bytes=%d", upload.outputID, len(upload.body))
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

func TestCircuitBreakerDisablesAfterFiveTransportFailures(t *testing.T) {
	stats := &cacheStats{}
	r := newRemoteClient(config{remoteURL: "http://127.0.0.1:1", token: "token", l1Dir: t.TempDir(), maxRemote: defaultMaxRemoteBytes}, stats)
	for range 5 {
		_, _, _ = r.get(t.TempDir(), sha("never-indexed"))
	}
	if !r.disabled.Load() {
		t.Fatal("remote was not disabled after five consecutive network errors")
	}
}

func TestReadOnlyEnvPreventsRemotePut(t *testing.T) {
	var puts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		puts.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	_, _ = configure(t, server.URL)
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
}
