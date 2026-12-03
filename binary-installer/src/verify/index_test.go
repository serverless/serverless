package verify

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

// publishIndex publishes versions-<n>.json, signed like an archive, and points
// versions-latest.txt at it.
func publishIndex(t *testing.T, h *host, n int, versions []string, signers ...signer) {
	t.Helper()
	name := fmt.Sprintf("versions-%d.json", n)
	list, _ := json.Marshal(Index{Sequence: n, SupportedVersions: versions, BlockedVersions: []string{"4.1.13"}})
	file := checksumFile(list, name)
	h.files["/"+name] = list
	h.files["/"+name+".sha256"] = file
	for _, s := range signers {
		h.files["/"+SignatureName(name, s.key)] = sign(t, s.priv, file)
	}
	h.files["/"+PointerName] = []byte(fmt.Sprintf("%d\n", n))
}

func fetchIndex(t *testing.T, ts *httptest.Server, min int, keys ...Key) (*Index, error) {
	t.Helper()
	index, _, _, err := FetchIndex(context.Background(), ts.Client(), ts.URL, keys, min)
	return index, err
}

func TestFetchIndexReturnsTheListThePointerNames(t *testing.T) {
	priv, key := newKey(t)
	h, ts := newHost(t)
	publishIndex(t, h, 41, []string{"4.47.0"}, signer{priv, key})
	publishIndex(t, h, 42, []string{"4.47.0", "4.48.0"}, signer{priv, key})
	index, err := fetchIndex(t, ts, 1, key)
	if err != nil {
		t.Fatal(err)
	}
	if index.Sequence != 42 || strings.Join(index.SupportedVersions, ",") != "4.47.0,4.48.0" || index.BlockedVersions[0] != "4.1.13" {
		t.Fatalf("got %+v", index)
	}
}

func TestFetchIndexFallsBackToTheNextTrustedKey(t *testing.T) {
	_, mainKey := newKey(t)
	standbyPriv, standbyKey := newKey(t)
	h, ts := newHost(t)
	publishIndex(t, h, 7, []string{"4.48.0"}, signer{standbyPriv, standbyKey})
	if _, err := fetchIndex(t, ts, 1, mainKey, standbyKey); err != nil {
		t.Fatal(err)
	}
}

func TestFetchIndexRefusesAListChangedAfterSigning(t *testing.T) {
	priv, key := newKey(t)
	h, ts := newHost(t)
	publishIndex(t, h, 7, []string{"4.48.0"}, signer{priv, key})
	h.files["/versions-7.json"] = []byte(`{"sequence":7,"supportedVersions":["6.6.6"],"blockedVersions":[]}`)
	if _, err := fetchIndex(t, ts, 1, key); code(err) != CodeIndexInvalid {
		t.Fatalf("got %v", err)
	}
}

// An older genuine list served again: refused once a newer one was verified.
func TestFetchIndexRefusesAListOlderThanTheMinimum(t *testing.T) {
	priv, key := newKey(t)
	h, ts := newHost(t)
	publishIndex(t, h, 30, []string{"4.40.0"}, signer{priv, key})
	_, err := fetchIndex(t, ts, 42, key)
	if code(err) != CodeIndexInvalid || !strings.Contains(err.Error(), "older than list 42") {
		t.Fatalf("got %v", err)
	}
	if _, err := fetchIndex(t, ts, 30, key); err != nil {
		t.Fatalf("the minimum itself must pass: %v", err)
	}
}

// A genuine list copied under a newer number does not pass for that number.
func TestFetchIndexRefusesAListServedUnderAnotherNumber(t *testing.T) {
	priv, key := newKey(t)
	h, ts := newHost(t)
	publishIndex(t, h, 30, []string{"4.40.0"}, signer{priv, key})
	for _, suffix := range []string{"", ".sha256", "." + "sha256." + key.ID + ".sig"} {
		h.files["/versions-99.json"+suffix] = h.files["/versions-30.json"+suffix]
	}
	h.files["/"+PointerName] = []byte("99")
	if _, err := fetchIndex(t, ts, 1, key); code(err) != CodeIndexInvalid {
		t.Fatalf("got %v", err)
	}
}

func TestFetchIndexRefusesAnUntrustedSignature(t *testing.T) {
	otherPriv, otherKey := newKey(t)
	_, key := newKey(t)
	h, ts := newHost(t)
	publishIndex(t, h, 7, []string{"4.48.0"}, signer{otherPriv, otherKey})
	h.files["/"+SignatureName("versions-7.json", key)] = h.files["/"+SignatureName("versions-7.json", otherKey)]
	if _, err := fetchIndex(t, ts, 1, key); code(err) != CodeIndexInvalid {
		t.Fatalf("got %v", err)
	}
	delete(h.files, "/"+SignatureName("versions-7.json", key))
	if _, err := fetchIndex(t, ts, 1, key); code(err) != CodeIndexInvalid {
		t.Fatalf("missing signature: got %v", err)
	}
}

func TestFetchIndexRefusesAMissingOrMalformedPointer(t *testing.T) {
	_, key := newKey(t)
	h, ts := newHost(t)
	// Not served: unavailable, so the launcher can use a list it has.
	var unavailable *UnavailableError
	if _, err := fetchIndex(t, ts, 1, key); !errors.As(err, &unavailable) || code(err) != "" {
		t.Fatalf("missing: got %v", err)
	}
	// Served, but not a pointer: invalid, whatever its length.
	for _, bad := range []string{"latest", "0", "-3", "1234567890", strings.Repeat("<html>", 20)} {
		h.files["/"+PointerName] = []byte(bad)
		if _, err := fetchIndex(t, ts, 1, key); code(err) != CodeIndexInvalid {
			t.Fatalf("%q: got %v", bad, err)
		}
	}
}

// A host that cannot be reached is not a verification failure: the launcher
// may then use a list it verified earlier.
func TestFetchIndexReturnsTransportErrorsUnchanged(t *testing.T) {
	_, key := newKey(t)
	_, ts := newHost(t)
	ts.Close()
	_, err := fetchIndex(t, ts, 1, key)
	if err == nil || IsVerificationError(err) {
		t.Fatalf("got %v", err)
	}
}
