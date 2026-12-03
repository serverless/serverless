package verify

import (
	"context"
	"crypto/ecdsa"
	"crypto/sha256"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

// host serves an archive with its checksum file and signatures, like the
// install host. Files can be replaced or removed per test.
type host struct {
	files    map[string][]byte
	archives atomic.Int32
}

func newHost(t *testing.T) (*host, *httptest.Server) {
	h := &host{files: map[string][]byte{}}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, ok := h.files[r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusForbidden) // what the install host answers
			return
		}
		if filepath.Ext(r.URL.Path) == ".tgz" {
			h.archives.Add(1)
		}
		w.Write(body)
	}))
	t.Cleanup(ts.Close)
	return h, ts
}

func publish(t *testing.T, h *host, archive []byte, signers ...signer) {
	t.Helper()
	name := "serverless-4.48.0.tgz"
	file := checksumFile(archive, name)
	h.files["/archives/"+name] = archive
	h.files["/archives/"+name+".sha256"] = file
	for _, s := range signers {
		h.files["/archives/"+SignatureName(name, s.key)] = sign(t, s.priv, file)
	}
}

type signer struct {
	priv *ecdsa.PrivateKey
	key  Key
}

func fetch(t *testing.T, ts *httptest.Server, keys ...Key) (Result, string, error) {
	t.Helper()
	dst := filepath.Join(t.TempDir(), "archive.tgz")
	res, err := FetchVerified(context.Background(), ts.Client(), ts.URL+"/archives/serverless-4.48.0.tgz", dst, keys, 1<<20)
	return res, dst, err
}

func TestFetchVerifiedKeepsAVerifiedArchive(t *testing.T) {
	priv, key := newKey(t)
	h, ts := newHost(t)
	archive := []byte("archive bytes")
	publish(t, h, archive, signer{priv, key})
	res, dst, err := fetch(t, ts, key)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(dst)
	if sha256.Sum256(got) != sha256.Sum256(archive) || res.KeyID != key.ID {
		t.Fatalf("got %q signed by %s", got, res.KeyID)
	}
}

// After a switch to the standby key, launchers that trust both still install.
func TestFetchVerifiedFallsBackToTheNextTrustedKey(t *testing.T) {
	_, mainKey := newKey(t)
	standbyPriv, standbyKey := newKey(t)
	h, ts := newHost(t)
	publish(t, h, []byte("archive bytes"), signer{standbyPriv, standbyKey})
	res, _, err := fetch(t, ts, mainKey, standbyKey)
	if err != nil || res.KeyID != standbyKey.ID {
		t.Fatalf("got %v, %v", res, err)
	}
}

func TestFetchVerifiedRefusesAChangedArchiveAndRemovesIt(t *testing.T) {
	priv, key := newKey(t)
	h, ts := newHost(t)
	publish(t, h, []byte("archive bytes"), signer{priv, key})
	h.files["/archives/serverless-4.48.0.tgz"] = []byte("changed bytes")
	_, dst, err := fetch(t, ts, key)
	if code(err) != CodeChecksumMismatch {
		t.Fatalf("got %v", err)
	}
	if _, statErr := os.Stat(dst); !os.IsNotExist(statErr) {
		t.Fatal("kept a changed archive")
	}
}

func TestFetchVerifiedRefusesAnUntrustedSignatureBeforeDownloading(t *testing.T) {
	otherPriv, otherKey := newKey(t)
	_, key := newKey(t)
	h, ts := newHost(t)
	publish(t, h, []byte("archive bytes"), signer{otherPriv, otherKey})
	// A forged signature published under the trusted key's name.
	h.files["/archives/"+SignatureName("serverless-4.48.0.tgz", key)] = h.files["/archives/"+SignatureName("serverless-4.48.0.tgz", otherKey)]
	_, _, err := fetch(t, ts, key)
	if code(err) != CodeSignatureInvalid {
		t.Fatalf("got %v", err)
	}
	if h.archives.Load() != 0 {
		t.Fatal("downloaded the archive before the signature verified")
	}
}

func TestFetchVerifiedReportsAMissingSignature(t *testing.T) {
	_, key := newKey(t)
	h, ts := newHost(t)
	publish(t, h, []byte("archive bytes"))
	if _, _, err := fetch(t, ts, key); code(err) != CodeSignatureUnavailable {
		t.Fatalf("got %v", err)
	}
	delete(h.files, "/archives/serverless-4.48.0.tgz.sha256")
	if _, _, err := fetch(t, ts, key); code(err) != CodeSignatureUnavailable {
		t.Fatalf("got %v", err)
	}
}

func TestFetchVerifiedStopsAnArchiveLargerThanAllowed(t *testing.T) {
	priv, key := newKey(t)
	h, ts := newHost(t)
	publish(t, h, make([]byte, 2<<20), signer{priv, key})
	if _, _, err := fetch(t, ts, key); code(err) != CodeChecksumMismatch {
		t.Fatalf("got %v", err)
	}
}

// A cancelled install, or a failure in transit, is not a verification result:
// it is returned as is, so it is reported as what it is and the skip switch
// (which applies only to verification results) never turns it into an
// unverified install.
func TestFetchVerifiedReturnsCancellationAndTransportErrorsAsIs(t *testing.T) {
	priv, key := newKey(t)
	h, ts := newHost(t)
	publish(t, h, []byte("archive"), signer{priv, key})

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	dst := filepath.Join(t.TempDir(), "archive.tgz")
	_, err := FetchVerified(ctx, ts.Client(), ts.URL+"/archives/serverless-4.48.0.tgz", dst, []Key{key}, 1<<20)
	if !errors.Is(err, context.Canceled) || IsVerificationError(err) {
		t.Fatalf("cancelled: got %v", err)
	}

	url := ts.URL
	ts.Close()
	_, err = FetchVerified(context.Background(), ts.Client(), url+"/archives/serverless-4.48.0.tgz", dst, []Key{key}, 1<<20)
	if err == nil || IsVerificationError(err) {
		t.Fatalf("unreachable host: got %v", err)
	}
}
