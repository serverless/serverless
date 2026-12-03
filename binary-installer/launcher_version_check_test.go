package main

import (
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
)

// checkLauncherVersion runs scripts/check-launcher-version.sh against a host
// whose installer-builds/latest.txt answers with status and body.
func checkLauncherVersion(t *testing.T, version string, status int, body string) (string, error) {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/installer-builds/latest.txt" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(status)
		w.Write([]byte(body))
	}))
	t.Cleanup(ts.Close)
	out, err := exec.Command("bash", "scripts/check-launcher-version.sh", version, ts.URL).CombinedOutput()
	return string(out), err
}

func TestLauncherVersionCheck(t *testing.T) {
	skipUnlessUnix(t)
	for _, c := range []struct {
		name, version string
		status        int
		body          string
		pass          bool
		says          string
	}{
		{"first release, latest.txt not published", "1.0.0", 403, "", true, "releasing the first one"},
		{"first release, latest.txt missing", "1.0.0", 404, "", true, "releasing the first one"},
		{"later release, latest.txt unreadable", "1.0.1", 403, "", false, "Only the first launcher, 1.0.0"},
		{"later release, latest.txt missing", "1.0.1", 404, "", false, "Only the first launcher, 1.0.0"},
		{"pointer with inner whitespace", "1.0.1", 200, "1.0. 0\n", false, "does not name a launcher version"},
		{"pointer with surrounding whitespace", "1.0.1", 200, "  1.0.0 \r\n", true, "after 1.0.0"},
		{"patch raised", "1.0.1", 200, "1.0.0\n", true, "after 1.0.0"},
		{"minor raised, patch lower", "1.1.0", 200, "1.0.9\n", true, "after 1.0.9"},
		{"numeric, not text, order", "1.10.0", 200, "1.9.0", true, "after 1.9.0"},
		{"not raised", "1.0.0", 200, "1.0.0\n", false, "raise VERSION above 1.0.0"},
		{"lower", "0.9.0", 200, "1.0.0\n", false, "raise VERSION above 1.0.0"},
		{"lower by text order only", "1.9.0", 200, "1.10.0", false, "raise VERSION above 1.10.0"},
		{"host error", "1.0.1", 500, "", false, "returned HTTP 500"},
		{"pointer is not a version", "1.0.1", 200, "<html>blocked</html>", false, "does not name a launcher version"},
		{"VERSION is not x.y.z", "1.0", 200, "1.0.0", false, "must be x.y.z"},
	} {
		t.Run(c.name, func(t *testing.T) {
			out, err := checkLauncherVersion(t, c.version, c.status, c.body)
			if (err == nil) != c.pass || !strings.Contains(out, c.says) {
				t.Fatalf("passed %v, want %v; output %q, want it to contain %q", err == nil, c.pass, out, c.says)
			}
		})
	}
}
