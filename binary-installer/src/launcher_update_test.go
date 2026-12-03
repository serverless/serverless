package version

import (
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"sf-core/src/verify"
)

// publishLauncher publishes a launcher build for this platform the way the
// launcher release does: the versioned binary, its one-line checksum file and
// key-named signature, and installer-builds/latest.txt.
func (h *indexHost) publishLauncher(t *testing.T, version string, binary []byte) string {
	t.Helper()
	name := fmt.Sprintf("serverless-%s-%s-%s", version, runtime.GOOS, runtime.GOARCH)
	sum := sha256.Sum256(binary)
	file := []byte(fmt.Sprintf("%x  %s\n", sum, name))
	digest := sha256.Sum256(file)
	sig, err := ecdsa.SignASN1(rand.Reader, h.priv, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	h.files["/installer-builds/"+name] = binary
	h.files["/installer-builds/"+name+".sha256"] = file
	h.files["/installer-builds/"+verify.SignatureName(name, h.key)] = []byte(base64.StdEncoding.EncodeToString(sig))
	h.files["/installer-builds/latest.txt"] = []byte(version + "\n")
	return name
}

func fetchLauncher(t *testing.T, h *indexHost) (string, string, error) {
	t.Helper()
	dst := filepath.Join(t.TempDir(), "serverless.new")
	v, err := FetchLatestLauncher(context.Background(), h.ts.Client(), h.ts.URL, dst)
	return v, dst, err
}

func withLauncherVersion(t *testing.T, v string) {
	prev := LauncherVersion
	LauncherVersion = v
	t.Cleanup(func() { LauncherVersion = prev })
}

func TestUpdateKeepsAVerifiedLauncher(t *testing.T) {
	h := newIndexHost(t)
	withLauncherVersion(t, "1.0.0")
	h.publishLauncher(t, "1.1.0", []byte("launcher 1.1.0"))
	v, dst, err := fetchLauncher(t, h)
	if err != nil || v != "1.1.0" {
		t.Fatalf("got %q, %v", v, err)
	}
	if got, _ := os.ReadFile(dst); string(got) != "launcher 1.1.0" {
		t.Fatalf("got %q", got)
	}
}

// A latest.txt that is not newer (a cache still serving an earlier one) means
// there is nothing to update: no download, no error, and no rollback.
func TestUpdateKeepsTheLauncherWhenThePointerIsNotNewer(t *testing.T) {
	for _, pointer := range []string{"1.1.0", "1.2.0"} {
		h := newIndexHost(t)
		withLauncherVersion(t, "1.2.0")
		h.publishLauncher(t, pointer, []byte("launcher "+pointer))
		_, dst, err := fetchLauncher(t, h)
		if !errors.Is(err, ErrLauncherCurrent) {
			t.Fatalf("%s: got %v", pointer, err)
		}
		if _, statErr := os.Stat(dst); !os.IsNotExist(statErr) {
			t.Fatalf("%s: wrote a file", pointer)
		}
	}
}

// The switch that skips Framework checks never skips the launcher's.
func TestUpdateRefusesAChangedLauncherEvenWithTheSwitch(t *testing.T) {
	h := newIndexHost(t)
	withLauncherVersion(t, "1.0.0")
	name := h.publishLauncher(t, "1.1.0", []byte("launcher 1.1.0"))
	h.files["/installer-builds/"+name] = []byte("changed")
	t.Setenv(disableVerificationEnv, "true")
	_, dst, err := fetchLauncher(t, h)
	if err == nil || !strings.Contains(err.Error(), "Nothing was replaced (LAUNCHER_SIGNATURE_INVALID)") {
		t.Fatalf("got %v", err)
	}
	if _, statErr := os.Stat(dst); !os.IsNotExist(statErr) {
		t.Fatal("kept a changed launcher")
	}
}

// A pointer that is not served is unavailable; one that is served but names
// no version is invalid.
func TestUpdateRefusesAMissingOrMalformedPointer(t *testing.T) {
	h := newIndexHost(t)
	if _, _, err := fetchLauncher(t, h); err == nil || !strings.Contains(err.Error(), "latest.txt returned HTTP 403. Nothing was replaced (LAUNCHER_SIGNATURE_UNAVAILABLE)") {
		t.Fatalf("missing: got %v", err)
	}
	h.files["/installer-builds/latest.txt"] = []byte("1.0.0/../../x")
	if _, _, err := fetchLauncher(t, h); err == nil || !strings.Contains(err.Error(), "did not name a launcher version. Nothing was replaced (LAUNCHER_SIGNATURE_INVALID)") {
		t.Fatalf("malformed: got %v", err)
	}
}

// A build whose checksum or signature is not served is unavailable, not
// invalid: nothing was served that failed to verify.
func TestUpdateReportsAnUnservedSignatureAsUnavailable(t *testing.T) {
	h := newIndexHost(t)
	withLauncherVersion(t, "1.0.0")
	name := h.publishLauncher(t, "1.1.0", []byte("launcher 1.1.0"))
	delete(h.files, "/installer-builds/"+name+".sha256")
	_, dst, err := fetchLauncher(t, h)
	var lerr *LauncherError
	if !errors.As(err, &lerr) || lerr.Code != CodeLauncherSignatureUnavailable {
		t.Fatalf("got %v", err)
	}
	if _, statErr := os.Stat(dst); !os.IsNotExist(statErr) {
		t.Fatal("wrote a file")
	}
}
