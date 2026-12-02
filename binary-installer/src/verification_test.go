package version

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"sf-core/src/verify"
)

// signedHost serves serverless-4.48.0.tgz with a checksum file signed by the
// returned key; tamper replaces the archive after signing.
func signedHost(t *testing.T, tamper bool) (*httptest.Server, verify.Key) {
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
	archive := []byte("archive bytes")
	checksum := []byte(fmt.Sprintf("%x  serverless-4.48.0.tgz\n", sha256.Sum256(archive)))
	sum := sha256.Sum256(checksum)
	sig, _ := ecdsa.SignASN1(rand.Reader, priv, sum[:])
	if tamper {
		archive = []byte("changed bytes")
	}
	files := map[string][]byte{
		"/archives/serverless-4.48.0.tgz":                                     archive,
		"/archives/serverless-4.48.0.tgz.sha256":                              checksum,
		"/archives/" + verify.SignatureName("serverless-4.48.0.tgz", keys[0]): []byte(base64.StdEncoding.EncodeToString(sig)),
	}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if body, ok := files[r.URL.Path]; ok {
			w.Write(body)
			return
		}
		w.WriteHeader(http.StatusForbidden)
	}))
	t.Cleanup(ts.Close)
	return ts, keys[0]
}

func withKeys(t *testing.T, key verify.Key) *[]string {
	t.Helper()
	var channels []string
	orig := trustedKeys
	trustedKeys = func(channel string) ([]verify.Key, error) {
		channels = append(channels, channel)
		return []verify.Key{key}, nil
	}
	t.Cleanup(func() { trustedKeys = orig })
	return &channels
}

func fetchTo(t *testing.T, ts *httptest.Server) (string, string, error) {
	dst := filepath.Join(t.TempDir(), "a.tgz")
	state, err := fetchVerifiedArchive(context.Background(), ts.Client(), ts.URL+"/archives/serverless-4.48.0.tgz", dst, "4.48.0")
	return dst, state, err
}

func TestVerifiedArchiveInstalls(t *testing.T) {
	ts, key := signedHost(t, false)
	withKeys(t, key)
	dst, state, err := fetchTo(t, ts)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(dst); string(got) != "archive bytes" {
		t.Fatalf("got %q", got)
	}
	if state != VerificationVerified {
		t.Fatalf("state %q", state)
	}
}

func TestUnverifiedArchiveStopsWithCodeAndDocsLink(t *testing.T) {
	t.Setenv(disableVerificationEnv, "")
	ts, key := signedHost(t, true)
	withKeys(t, key)
	_, _, err := fetchTo(t, ts)
	if err == nil {
		t.Fatal("installed a changed archive")
	}
	msg := err.Error()
	for _, want := range []string{"Serverless Framework v4.48.0 was not installed", "RELEASE_CHECKSUM_MISMATCH", "Nothing was extracted or run", verifyingDocsURL + "#release-checksum-mismatch"} {
		if !strings.Contains(msg, want) {
			t.Errorf("message %q lacks %q", msg, want)
		}
	}
	if strings.Contains(msg, disableVerificationEnv) {
		t.Errorf("the error names the skip variable: %q", msg)
	}
}

func TestSkipSwitchInstallsWithAWarningNamingTheFailedCheck(t *testing.T) {
	t.Setenv(disableVerificationEnv, "true")
	ts, key := signedHost(t, true)
	withKeys(t, key)
	var err error
	var state string
	out := captureStderr(t, func() { _, state, err = fetchTo(t, ts) })
	if err != nil {
		t.Fatal(err)
	}
	if state != VerificationSkipped {
		t.Fatalf("state %q", state)
	}
	if !strings.Contains(out, "installed without verification (RELEASE_CHECKSUM_MISMATCH)") || !strings.Contains(out, disableVerificationEnv) {
		t.Fatalf("warning was %q", out)
	}
}

func TestSkipSwitchAcceptsOnlyTrueOrOne(t *testing.T) {
	for _, v := range []string{"yes", "false", "0", "TRUE"} {
		t.Setenv(disableVerificationEnv, v)
		if verificationDisabled() {
			t.Errorf("%q turned verification off", v)
		}
	}
	for _, v := range []string{"true", "1"} {
		t.Setenv(disableVerificationEnv, v)
		if !verificationDisabled() {
			t.Errorf("%q did not turn verification off", v)
		}
	}
}

func TestCanaryArchivesUseTheCanaryKeys(t *testing.T) {
	if channelOf("https://install.serverless-dev.com/archives/canary-abc1234.tgz") != "canary" ||
		channelOf("https://install.serverless.com/archives/serverless-4.48.0.tgz") != "stable" {
		t.Fatal("wrong channel")
	}
}

// A stable archive signed only by the canary key is refused: each channel
// trusts its own keys only.
func TestStableArchiveSignedWithTheCanaryKeyIsRefused(t *testing.T) {
	t.Setenv(disableVerificationEnv, "")
	ts, canaryKey := signedHost(t, false)
	_, stableKey := signedHost(t, false)
	orig := trustedKeys
	trustedKeys = func(channel string) ([]verify.Key, error) {
		if channel == "canary" {
			return []verify.Key{canaryKey}, nil
		}
		return []verify.Key{stableKey}, nil
	}
	t.Cleanup(func() { trustedKeys = orig })

	dst, _, err := fetchTo(t, ts)
	if err == nil || !strings.Contains(err.Error(), "RELEASE_SIGNATURE_UNAVAILABLE") {
		t.Fatalf("a stable archive signed with the canary key was accepted or failed otherwise: %v", err)
	}
	if _, statErr := os.Stat(dst); !os.IsNotExist(statErr) {
		t.Fatal("the refused archive was kept")
	}
}
