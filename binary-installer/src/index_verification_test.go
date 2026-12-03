package version

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sf-core/src/metadata"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sf-core/src/verify"
)

// indexHost serves a signed versions index like the install host.
type indexHost struct {
	priv  *ecdsa.PrivateKey
	key   verify.Key
	files map[string][]byte
	hits  atomic.Int32
	ts    *httptest.Server
}

func newIndexHost(t *testing.T) *indexHost {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	keys, err := verify.ParseKeys(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	if err != nil {
		t.Fatal(err)
	}
	h := &indexHost{priv: priv, key: keys[0], files: map[string][]byte{}}
	h.ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.hits.Add(1)
		body, ok := h.files[r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.Write(body)
	}))
	t.Cleanup(h.ts.Close)
	home := t.TempDir()
	// os.UserHomeDir reads USERPROFILE on Windows and HOME elsewhere.
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	prevKeys, prevFloor := trustedKeys, indexFloor
	trustedKeys = func(string) ([]verify.Key, error) { return keys, nil }
	t.Cleanup(func() { trustedKeys, indexFloor = prevKeys, prevFloor })
	return h
}

func (h *indexHost) publish(t *testing.T, n int, versions ...string) {
	t.Helper()
	h.publishWith(t, h.priv, h.key, n, versions...)
}

// newSigningKey returns a key pair the host can sign with, as a launcher sees it.
func newSigningKey(t *testing.T) (*ecdsa.PrivateKey, verify.Key) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	keys, err := verify.ParseKeys(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	if err != nil {
		t.Fatal(err)
	}
	return priv, keys[0]
}

func (h *indexHost) publishWith(t *testing.T, priv *ecdsa.PrivateKey, key verify.Key, n int, versions ...string) {
	t.Helper()
	name := fmt.Sprintf("versions-%d.json", n)
	list, _ := json.Marshal(verify.Index{Sequence: n, SupportedVersions: versions, BlockedVersions: []string{}})
	sum := sha256.Sum256(list)
	file := []byte(fmt.Sprintf("%x  %s\n", sum, name))
	digest := sha256.Sum256(file)
	sig, err := ecdsa.SignASN1(rand.Reader, priv, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	h.files["/"+name] = list
	h.files["/"+name+".sha256"] = file
	h.files["/"+verify.SignatureName(name, key)] = []byte(base64.StdEncoding.EncodeToString(sig))
	h.files["/"+verify.PointerName] = []byte(fmt.Sprint(n))
}

func captureStderrOf(t *testing.T, fn func()) string {
	t.Helper()
	r, w, _ := os.Pipe()
	prev := os.Stderr
	os.Stderr = w
	fn()
	w.Close()
	os.Stderr = prev
	var buf bytes.Buffer
	io.Copy(&buf, r)
	return buf.String()
}

func TestVerifiedVersionsAreFetchedAndCached(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.47.0", "4.48.0")
	vf, err := getVerifiedVersionsFile(h.ts.URL, false)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(vf.SupportedVersions, ",") != "4.47.0,4.48.0" {
		t.Fatalf("got %v", vf.SupportedVersions)
	}
	if _, err := os.Stat(verifiedCachePath()); err != nil {
		t.Fatalf("not cached: %v", err)
	}
	// Within a day the cached list is used without asking the host.
	before := h.hits.Load()
	if _, err := getVerifiedVersionsFile(h.ts.URL, false); err != nil || h.hits.Load() != before {
		t.Fatalf("asked the host again (%v)", err)
	}
}

// An older genuine list served again does not replace the newer one.
func TestAnOlderListServedAgainKeepsTheNewerOne(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.47.0", "4.48.0")
	if _, err := getVerifiedVersionsFile(h.ts.URL, true); err != nil {
		t.Fatal(err)
	}
	h.publish(t, 30, "4.40.0")
	var vf *metadataVersionsFile
	stderr := captureStderrOf(t, func() {
		got, err := getVerifiedVersionsFile(h.ts.URL, true)
		if err != nil {
			t.Fatal(err)
		}
		vf = (*metadataVersionsFile)(got)
	})
	if strings.Join(vf.SupportedVersions, ",") != "4.47.0,4.48.0" || !strings.Contains(stderr, "RELEASE_INDEX_INVALID") || !strings.Contains(stderr, "list 42") {
		t.Fatalf("got %v, stderr %q", vf.SupportedVersions, stderr)
	}
}

func TestAListBelowTheFloorIsRefused(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.48.0")
	indexFloor = "50"
	_, err := getVerifiedVersionsFile(h.ts.URL, false)
	if err == nil || !strings.Contains(err.Error(), "RELEASE_INDEX_INVALID") || !strings.Contains(err.Error(), "#release-index-invalid") {
		t.Fatalf("got %v", err)
	}
}

func TestATamperedListIsRefusedWithNothingCached(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.48.0")
	h.files["/versions-42.json"] = []byte(`{"sequence":42,"supportedVersions":["6.6.6"],"blockedVersions":[]}`)
	_, err := getVerifiedVersionsFile(h.ts.URL, false)
	if err == nil || !strings.Contains(err.Error(), "Nothing was installed (RELEASE_INDEX_INVALID)") {
		t.Fatalf("got %v", err)
	}
}

func TestOfflineUsesTheVerifiedListThenTheLegacyCache(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.48.0")
	if _, err := getVerifiedVersionsFile(h.ts.URL, true); err != nil {
		t.Fatal(err)
	}
	h.ts.Close()
	vf, err := getVerifiedVersionsFile(h.ts.URL, true)
	if err != nil || vf.SupportedVersions[0] != "4.48.0" {
		t.Fatalf("got %v, %v", vf, err)
	}
	// No verified list yet: the cache an older launcher wrote, as before.
	os.Remove(verifiedCachePath())
	dir, legacy := metadataCachePaths()
	os.MkdirAll(dir, 0o755)
	os.WriteFile(legacy, []byte(`{"supportedVersions":["4.30.0"],"blockedVersions":[]}`), 0o644)
	vf, err = getVerifiedVersionsFile(h.ts.URL, true)
	if err != nil || vf.SupportedVersions[0] != "4.30.0" {
		t.Fatalf("got %v, %v", vf, err)
	}
}

// A host or proxy that answers with an error status is unavailable, not
// invalid: the launcher keeps using the list it has, as launchers always did,
// so existing users are never stopped by an outage or a path-filtering proxy.
func TestAnErrorStatusFallsBackToTheListThisMachineHas(t *testing.T) {
	h := newIndexHost(t)
	dir, legacy := metadataCachePaths()
	os.MkdirAll(dir, 0o755)
	os.WriteFile(legacy, []byte(`{"supportedVersions":["4.30.0"],"blockedVersions":[]}`), 0o644)
	// Nothing published: every list file answers 403, like a proxy that
	// allows only versions.json and the archives.
	var vf *metadata.VersionsFile
	var err error
	stderr := captureStderrOf(t, func() { vf, err = getVerifiedVersionsFile(h.ts.URL, true) })
	if err != nil || vf.SupportedVersions[0] != "4.30.0" {
		t.Fatalf("got %v, %v", vf, err)
	}
	// Said once, since the fallback counts as the day's check.
	if !strings.Contains(stderr, "Using the list an older launcher cached on this machine") {
		t.Fatalf("printed %q", stderr)
	}
	if again := captureStderrOf(t, func() { vf, err = getVerifiedVersionsFile(h.ts.URL, false) }); again != "" || err != nil || vf.SupportedVersions[0] != "4.30.0" {
		t.Fatalf("second run: %v, %v, printed %q", vf, err, again)
	}
}

// A response that is not the list (a proxy's block page served with 200)
// is treated like a list that is not served: the machine's own list keeps
// working, with a warning, instead of every command stopping.
func TestAPageThatIsNotTheListFallsBackToTheListThisMachineHas(t *testing.T) {
	h := newIndexHost(t)
	h.files["/versions-latest.txt"] = []byte("<html>blocked</html>")
	dir, legacy := metadataCachePaths()
	os.MkdirAll(dir, 0o755)
	os.WriteFile(legacy, []byte(`{"supportedVersions":["4.30.0"],"blockedVersions":[]}`), 0o644)
	var vf *metadata.VersionsFile
	var err error
	stderr := captureStderrOf(t, func() { vf, err = getVerifiedVersionsFile(h.ts.URL, true) })
	if err != nil || vf.SupportedVersions[0] != "4.30.0" || !strings.Contains(stderr, "(RELEASE_INDEX_INVALID)") {
		t.Fatalf("got %v, %v, printed %q", vf, err, stderr)
	}
}

// The switch's unsigned list is for that command only: it is not cached, so a
// later command without the switch does not quietly use it.
func TestTheSwitchDoesNotCacheTheUnsignedList(t *testing.T) {
	h := newIndexHost(t)
	h.files["/versions.json"] = []byte(`{"supportedVersions":["4.48.0"],"blockedVersions":[]}`)
	t.Setenv(disableVerificationEnv, "true")
	captureStderrOf(t, func() {
		if _, err := getVerifiedVersionsFile(h.ts.URL, true); err != nil {
			t.Fatal(err)
		}
	})
	if readLegacyVersions() != nil {
		t.Fatal("cached the unsigned list")
	}
	t.Setenv(disableVerificationEnv, "")
	if _, err := getVerifiedVersionsFile(h.ts.URL, true); err == nil || !strings.Contains(err.Error(), "RELEASE_INDEX_INVALID") {
		t.Fatalf("got %v", err)
	}
}

// A fresh machine (no list of its own) whose network does not serve the
// signed list stops with the reason code, and the switch unblocks it.
func TestAFreshMachineWithoutTheSignedListStopsUnlessTheSwitchIsSet(t *testing.T) {
	h := newIndexHost(t)
	h.files["/versions.json"] = []byte(`{"supportedVersions":["4.48.0"],"blockedVersions":[]}`)
	t.Setenv(disableVerificationEnv, "")
	_, err := getVerifiedVersionsFile(h.ts.URL, true)
	if err == nil || !strings.Contains(err.Error(), "Nothing was installed (RELEASE_INDEX_INVALID)") || !strings.Contains(err.Error(), "#release-index-invalid") {
		t.Fatalf("got %v", err)
	}
	t.Setenv(disableVerificationEnv, "true")
	var vf *metadata.VersionsFile
	stderr := captureStderrOf(t, func() { vf, err = getVerifiedVersionsFile(h.ts.URL, true) })
	if err != nil || strings.Join(vf.SupportedVersions, ",") != "4.48.0" || !strings.Contains(stderr, "without verification (RELEASE_INDEX_INVALID)") {
		t.Fatalf("got %v, %v, stderr %q", vf, err, stderr)
	}
}

func TestTheSwitchFallsBackToTheUnsignedListWithAWarning(t *testing.T) {
	h := newIndexHost(t)
	h.files["/versions-latest.txt"] = []byte("not a number")
	h.files["/versions.json"] = []byte(`{"supportedVersions":["4.48.0"],"blockedVersions":[]}`)
	t.Setenv(disableVerificationEnv, "true")
	var vfVersions []string
	stderr := captureStderrOf(t, func() {
		vf, err := getVerifiedVersionsFile(h.ts.URL, true)
		if err != nil {
			t.Fatal(err)
		}
		vfVersions = vf.SupportedVersions
	})
	if strings.Join(vfVersions, ",") != "4.48.0" || !strings.Contains(stderr, "without verification (RELEASE_INDEX_INVALID)") {
		t.Fatalf("got %v, stderr %q", vfVersions, stderr)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(verifiedCachePath()), "versions-verified.json")); err == nil {
		t.Fatal("cached an unverified list as verified")
	}
}

type metadataVersionsFile = struct {
	BlockedVersions   []string `json:"blockedVersions"`
	SupportedVersions []string `json:"supportedVersions"`
}

func metadataCachePaths() (string, string) {
	dir := filepath.Dir(verifiedCachePath())
	return dir, filepath.Join(dir, "versions.json")
}

// A stolen key signs a list with an inflated number; every later real list is
// lower, so launchers that saw it refuse them. Once launchers no longer trust
// that key, its list and number are dropped and the next real list passes.
func TestReplacingAStolenKeyRecoversFromAnInflatedList(t *testing.T) {
	h := newIndexHost(t)
	stolenPriv, stolenKey := newSigningKey(t)
	trustedKeys = func(string) ([]verify.Key, error) { return []verify.Key{stolenKey, h.key}, nil }
	h.publishWith(t, stolenPriv, stolenKey, 999999999, "6.6.6")
	if _, err := getVerifiedVersionsFile(h.ts.URL, true); err != nil {
		t.Fatal(err)
	}
	// Still trusting the stolen key: the real list 43 is refused.
	h.publish(t, 43, "4.48.0", "4.49.0")
	stderr := captureStderrOf(t, func() {
		if _, err := getVerifiedVersionsFile(h.ts.URL, true); err != nil {
			t.Fatal(err)
		}
	})
	if !strings.Contains(stderr, "list 999999999") {
		t.Fatalf("expected the inflated list to be kept, stderr %q", stderr)
	}
	// A launcher that no longer trusts the stolen key recovers.
	trustedKeys = func(string) ([]verify.Key, error) { return []verify.Key{h.key}, nil }
	vf, err := getVerifiedVersionsFile(h.ts.URL, true)
	if err != nil || strings.Join(vf.SupportedVersions, ",") != "4.48.0,4.49.0" {
		t.Fatalf("got %v, %v", vf, err)
	}
}

// A cached list with no record of the key that verified it is not trusted.
func TestACachedListWithoutItsKeyIsIgnored(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.48.0")
	if _, err := getVerifiedVersionsFile(h.ts.URL, true); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(verifiedCachePath())
	if err != nil {
		t.Fatal(err)
	}
	var cache map[string]any
	if err := json.Unmarshal(raw, &cache); err != nil || cache["keyId"] != h.key.ID || cache["sequence"] != float64(42) {
		t.Fatalf("cache %s (%v), want keyId %s and sequence 42 in one record", raw, err, h.key.ID)
	}
	delete(cache, "keyId")
	raw, _ = json.Marshal(cache)
	os.WriteFile(verifiedCachePath(), raw, 0o644)
	h.ts.Close()
	// Offline, with no trustworthy verified list: the legacy cache, or an error.
	if _, err := getVerifiedVersionsFile(h.ts.URL, true); err == nil {
		t.Fatal("used a cached list whose key is unknown")
	}
}

// A newer launcher, built when list 50 was current, finds list 42 cached by
// an older launcher and checked today. It asks the host instead of reusing
// list 42, and never falls back to it.
func TestACachedListBelowTheFloorIsNotReused(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.48.0")
	if _, err := getVerifiedVersionsFile(h.ts.URL, false); err != nil {
		t.Fatal(err)
	}
	// An older launcher also left the unsigned list: neither is reused.
	_, legacy := metadataCachePaths()
	os.WriteFile(legacy, []byte(`{"supportedVersions":["4.30.0"],"blockedVersions":[]}`), 0o644)
	indexFloor = "50"
	h.publish(t, 50, "4.48.0", "4.50.0")
	before := h.hits.Load()
	vf, err := getVerifiedVersionsFile(h.ts.URL, false)
	if err != nil || h.hits.Load() == before || strings.Join(vf.SupportedVersions, ",") != "4.48.0,4.50.0" {
		t.Fatalf("got %v, %v (asked the host: %v)", vf, err, h.hits.Load() != before)
	}

	// The same machine offline, with list 42 cached and no legacy list: no
	// verified list, as on a machine that has none.
	os.Remove(verifiedCachePath())
	os.Remove(legacy)
	indexFloor = "0"
	h.publish(t, 42, "4.48.0")
	if _, err := getVerifiedVersionsFile(h.ts.URL, true); err != nil {
		t.Fatal(err)
	}
	indexFloor = "50"
	h.ts.Close()
	if vf, err := getVerifiedVersionsFile(h.ts.URL, true); err == nil {
		t.Fatalf("fell back to a list below the floor: %v", vf.SupportedVersions)
	}
	// With a legacy list, that list, as on a machine that has no verified one.
	os.WriteFile(legacy, []byte(`{"supportedVersions":["4.30.0"],"blockedVersions":[]}`), 0o644)
	vf, err = getVerifiedVersionsFile(h.ts.URL, true)
	if err != nil || strings.Join(vf.SupportedVersions, ",") != "4.30.0" {
		t.Fatalf("got %v, %v", vf, err)
	}
}

// A launcher that verified an older list while another launcher cached a
// newer one keeps the newer one, and uses it.
func TestWritingAnOlderListKeepsTheNewerCachedOne(t *testing.T) {
	h := newIndexHost(t)
	keys := []verify.Key{h.key}
	path := verifiedCachePath()
	newer := &verify.Index{Sequence: 43, SupportedVersions: []string{"4.48.0", "4.49.0"}}
	older := &verify.Index{Sequence: 42, SupportedVersions: []string{"4.48.0"}}
	if got, _ := writeVerifiedCache(path, newer, h.key.ID, keys); got.Sequence != 43 {
		t.Fatalf("got list %d", got.Sequence)
	}
	if got, cached := writeVerifiedCache(path, older, h.key.ID, keys); got.Sequence != 43 || !cached {
		t.Fatalf("returned list %d, want the newer cached 43", got.Sequence)
	}
	if got := readVerifiedCache(path, keys); got == nil || got.Sequence != 43 {
		t.Fatalf("cached %v, want list 43", got)
	}
}

// Launchers writing lists at the same time leave the newest one cached.
func TestConcurrentCacheWritesKeepTheNewestList(t *testing.T) {
	h := newIndexHost(t)
	keys := []verify.Key{h.key}
	path := verifiedCachePath()
	prev := cacheLockPollInterval
	cacheLockPollInterval = time.Millisecond
	t.Cleanup(func() { cacheLockPollInterval = prev })
	var wg sync.WaitGroup
	for n := 1; n <= 20; n++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			writeVerifiedCache(path, &verify.Index{Sequence: n, SupportedVersions: []string{"4.48.0"}}, h.key.ID, keys)
		}(n)
	}
	wg.Wait()
	if got := readVerifiedCache(path, keys); got == nil || got.Sequence != 20 {
		t.Fatalf("cached %v, want list 20", got)
	}
}

// When another launcher holds the cache lock past the wait, the list is used
// but not cached: that launcher may be writing a newer one, which must not
// be replaced.
func TestABusyCacheLockLeavesTheCacheToItsHolder(t *testing.T) {
	h := newIndexHost(t)
	keys := []verify.Key{h.key}
	path := verifiedCachePath()
	prevPoll, prevWait := cacheLockPollInterval, cacheLockWaitTimeout
	cacheLockPollInterval, cacheLockWaitTimeout = time.Millisecond, 50*time.Millisecond
	t.Cleanup(func() { cacheLockPollInterval, cacheLockWaitTimeout = prevPoll, prevWait })
	writeVerifiedCache(path, &verify.Index{Sequence: 41, SupportedVersions: []string{"4.48.0"}}, h.key.ID, keys)

	unlock, busy := lockVerifiedCache(path)
	if busy {
		t.Fatal("the test could not take the cache lock")
	}
	defer unlock()
	got, cached := writeVerifiedCache(path, &verify.Index{Sequence: 42, SupportedVersions: []string{"4.48.0"}}, h.key.ID, keys)
	if got.Sequence != 42 || cached {
		t.Fatalf("returned list %d (cached %v), want the verified list 42, not cached", got.Sequence, cached)
	}
	if cached := readVerifiedCache(path, keys); cached == nil || cached.Sequence != 41 {
		t.Fatalf("cached %v, want list 41 left for the lock holder", cached)
	}
}

// A list fetched while another launcher holds the cache lock is used but not
// cached, so it does not count as the day's check: the next command asks the
// host again instead of reusing the older cached list for a day.
func TestAListThatWasNotCachedIsFetchedAgain(t *testing.T) {
	h := newIndexHost(t)
	prevPoll, prevWait := cacheLockPollInterval, cacheLockWaitTimeout
	cacheLockPollInterval, cacheLockWaitTimeout = time.Millisecond, 50*time.Millisecond
	t.Cleanup(func() { cacheLockPollInterval, cacheLockWaitTimeout = prevPoll, prevWait })
	h.publish(t, 41, "4.47.0")
	if _, err := getVerifiedVersionsFile(h.ts.URL, false); err != nil {
		t.Fatal(err)
	}
	h.publish(t, 42, "4.47.0", "4.48.0")
	unlock, busy := lockVerifiedCache(verifiedCachePath())
	if busy {
		t.Fatal("the test could not take the cache lock")
	}
	vf, err := getVerifiedVersionsFile(h.ts.URL, true)
	unlock()
	if err != nil || strings.Join(vf.SupportedVersions, ",") != "4.47.0,4.48.0" {
		t.Fatalf("got %v, %v; want list 42", vf, err)
	}
	vf, err = getVerifiedVersionsFile(h.ts.URL, false)
	if err != nil || strings.Join(vf.SupportedVersions, ",") != "4.47.0,4.48.0" {
		t.Fatalf("next command got %v, %v; want list 42 fetched again, not the cached 41", vf, err)
	}
	if cached := readVerifiedCache(verifiedCachePath(), []verify.Key{h.key}); cached == nil || cached.Sequence != 42 {
		t.Fatalf("cached %v, want list 42", cached)
	}
}

// An older launcher on the same machine refreshes the unsigned versions.json
// and the shared update timestamp. That must not keep this launcher on the
// unsigned list: it still asks for the signed list, and uses it.
func TestAnOlderLaunchersRecentCheckDoesNotSkipTheSignedList(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.48.0")
	dir, legacy := metadataCachePaths()
	os.MkdirAll(dir, 0o755)
	os.WriteFile(legacy, []byte(`{"supportedVersions":["4.30.0"],"blockedVersions":[]}`), 0o644)
	metadata.TouchLocalMetadataTimestamp()
	vf, err := getVerifiedVersionsFile(h.ts.URL, false)
	if err != nil || len(vf.SupportedVersions) != 1 || vf.SupportedVersions[0] != "4.48.0" {
		t.Fatalf("got %v, %v", vf, err)
	}
}

// A check time in the future does not postpone the next check: the host is
// asked again and the check time is set to now.
func TestACheckTimeInTheFutureDoesNotPostponeTheCheck(t *testing.T) {
	h := newIndexHost(t)
	h.publish(t, 42, "4.47.0")
	if _, err := getVerifiedVersionsFile(h.ts.URL, false); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(365 * 24 * time.Hour)
	if err := os.Chtimes(indexCheckedPath(), future, future); err != nil {
		t.Fatal(err)
	}
	h.publish(t, 43, "4.47.0", "4.48.0")
	before := h.hits.Load()
	vf, err := getVerifiedVersionsFile(h.ts.URL, false)
	if err != nil || h.hits.Load() == before || len(vf.SupportedVersions) != 2 {
		t.Fatalf("did not ask the host again: %v, %v", vf, err)
	}
	if info, err := os.Stat(indexCheckedPath()); err != nil || info.ModTime().After(time.Now().Add(time.Minute)) {
		t.Fatalf("check time not reset: %v", err)
	}
}
