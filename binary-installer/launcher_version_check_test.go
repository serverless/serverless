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
func checkLauncherVersion(t *testing.T, version string, status int, body string, args ...string) (string, error) {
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
	out, err := exec.Command("bash", append([]string{"scripts/check-launcher-version.sh", version, ts.URL}, args...)...).CombinedOutput()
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
		first         string
	}{
		{"first release, latest.txt not published", "1.0.0", 403, "", true, "releasing 1.0.0", "true"},
		{"first release, latest.txt missing", "1.0.0", 404, "", true, "releasing 1.0.0", "true"},
		{"release after a run that stopped before publishing", "1.0.1", 404, "", true, "releasing 1.0.1", "true"},
		{"latest.txt unreadable, not started as the first", "1.0.1", 403, "", false, "No launcher is published yet' selected", "false"},
		{"latest.txt missing, not started as the first", "1.0.0", 404, "", false, "No launcher is published yet' selected", "false"},
		{"latest.txt missing, no first argument", "1.0.0", 404, "", false, "No launcher is published yet' selected", ""},
		{"started as the first, but a launcher is published", "1.0.0", 200, "1.0.0\n", false, "raise VERSION above 1.0.0", "true"},
		{"pointer with inner whitespace", "1.0.1", 200, "1.0. 0\n", false, "does not name a launcher version", "false"},
		{"pointer with surrounding whitespace", "1.0.1", 200, "  1.0.0 \r\n", true, "after 1.0.0", "false"},
		{"pointer split across lines", "1.0.1", 200, "1.0.\n0\n", false, "does not name a launcher version", "false"},
		{"pointer holding a NUL byte", "1.0.1", 200, "1.0.\x000\n", false, "does not name a launcher version", "false"},
		{"patch raised", "1.0.1", 200, "1.0.0\n", true, "after 1.0.0", "false"},
		{"minor raised, patch lower", "1.1.0", 200, "1.0.9\n", true, "after 1.0.9", "false"},
		{"numeric, not text, order", "1.10.0", 200, "1.9.0", true, "after 1.9.0", "false"},
		{"not raised", "1.0.0", 200, "1.0.0\n", false, "raise VERSION above 1.0.0", "false"},
		{"lower", "0.9.0", 200, "1.0.0\n", false, "raise VERSION above 1.0.0", "false"},
		{"lower by text order only", "1.9.0", 200, "1.10.0", false, "raise VERSION above 1.10.0", "false"},
		{"host error", "1.0.1", 500, "", false, "returned HTTP 500", "false"},
		{"pointer is not a version", "1.0.1", 200, "<html>blocked</html>", false, "does not name a launcher version", "false"},
		{"VERSION is not x.y.z", "1.0", 200, "1.0.0", false, "must be x.y.z", "false"},
	} {
		t.Run(c.name, func(t *testing.T) {
			out, err := checkLauncherVersion(t, c.version, c.status, c.body, c.first)
			if (err == nil) != c.pass || !strings.Contains(out, c.says) {
				t.Fatalf("passed %v, want %v; output %q, want it to contain %q", err == nil, c.pass, out, c.says)
			}
		})
	}
}

// The publish job runs the check again right before it writes anything, with
// republish set: a re-run may finish publishing the same version, but an
// older release re-run after a newer one was published stops.
func TestLauncherVersionCheckBeforePublishing(t *testing.T) {
	skipUnlessUnix(t)
	for _, c := range []struct {
		name, version string
		status        int
		body, first   string
		pass          bool
		says          string
	}{
		{"nothing published by this release yet", "1.1.0", 200, "1.0.0\n", "false", true, "after 1.0.0"},
		{"this release already named in latest.txt", "1.1.0", 200, "1.1.0\n", "false", true, "completing its publication"},
		{"a newer release published since", "1.1.0", 200, "1.2.0\n", "false", false, "raise VERSION above 1.2.0"},
		{"first launcher, latest.txt not written yet", "1.0.0", 404, "", "true", true, "releasing 1.0.0"},
		{"latest.txt missing, not started as the first", "1.1.0", 404, "", "false", false, "No launcher is published yet' selected"},
	} {
		t.Run(c.name, func(t *testing.T) {
			out, err := checkLauncherVersion(t, c.version, c.status, c.body, c.first, "true")
			if (err == nil) != c.pass || !strings.Contains(out, c.says) {
				t.Fatalf("passed %v, want %v; output %q, want it to contain %q", err == nil, c.pass, out, c.says)
			}
		})
	}
}
